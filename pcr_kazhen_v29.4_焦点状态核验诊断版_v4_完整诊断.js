// ============================================================
//  PCR 卡帧小工具 v29.4（v31 逻辑同步版，AutoJs6）
//
//  界面沿用 v29 的文字按钮（无图标美化），逻辑同步 v31 的全部修复：
//   · 「卡画面」串行焦点线程、启动失败自恢复、看门狗解锁；
//   · 看门狗重建线程期间用 recovering 封锁「卡帧」入口，避免半成品状态；
//   · drainCycleSignals() 统一清理信号，旧线程不会误清新任务状态；
//   · 点击线程不再等「已开始」信号（删除 tapStartSem），时序更直接；
//   · press() 返回 false 判定为点击失败；
//   · 「卡画面」点击时同样检查/引导无障碍服务；
//   · 拖动 setPosition 加异常保护；TAP_X 校验允许 ".5" 写法；
//   · 卡画面焦点等待超时常量化（LOCK_FOCUS_WARN_MS）、面板避让边距量化。
//
//  操作方式：
//   轻点左侧「≡」调节面板透明度（每点一下降一档）；
//   长按「≡」弹出菜单：「调」修改参数，「退出」关闭悬浮窗并结束脚本；
//   按住「≡」拖动：移动面板位置。
//   战斗中点悬浮窗「卡帧」：先点暂停框外的空白处关掉暂停页，
//   再让游戏短暂失焦，使游戏每次只往前走一小步。
//   「卡画面」：点一下锁定（关暂停页并持续保持失焦），再点一下解锁。
//   长按「卡帧」/「卡画面」可清零各自计数。
//
//  注意：Android 不是实时系统，固定毫秒数不能绝对保证帧数。
//        正式使用请保持 DEBUG = false（日志窗本身会增加抖动）。
// ============================================================

// ============================================================
// 可调参数（可在菜单「调」里修改并持久化）
// ============================================================
var HOLD_MS = 20;     // 失焦保持毫秒数（范围 5~1000）
var OVERLAP_MS = 0;   // 点击与失焦的先后（范围 -1~500）
                      //   0  = 点击和失焦几乎同时（默认）
                      //  -1  = 点击完成后再失焦
                      //  >0  = 点击开始后，再等这么多毫秒失焦
var TAP_X = 0.03;     // 关暂停页的点击位置：屏幕宽度比例（0~1）
var TOP_MARGIN = 30;  // 关暂停页的点击位置：离屏幕顶部的像素数
var ALPHAS = [1.0, 0.7, 0.45, 0.25];  // 「≡」轻点循环的透明度档位
var DEBUG = false;    // true = 弹日志窗并输出耗时统计（会增加抖动）
var SLOW_MS = 40;     // DEBUG 时：整轮超过这个毫秒数就输出完整时间线

// ============================================================
// 固定常量
// ============================================================
var HOLD_MIN = 5, HOLD_MAX = 1000;          // HOLD_MS 的合法范围
var OVERLAP_MIN = -1, OVERLAP_MAX = 500;    // OVERLAP_MS 的合法范围
var UI_WAIT_MS = 50;            // 等界面线程执行焦点操作的上限
var TAP_WAIT_MS = 1000;         // 等点击线程「结束」的上限
var WATCHDOG_MS = 3000;         // 一轮卡帧超过此时长判为卡死并重启线程
var LOCK_FOCUS_WARN_MS = 1000;  // 卡画面焦点请求超过此时长输出警告
var ACTION_DOWN = 0, ACTION_UP = 1, ACTION_MOVE = 2, ACTION_CANCEL = 3;
var TAP_MS = 300;               // 「≡」轻点：按下到抬起不超过此时长
var LONG_PRESS_MS = 400;        // 「≡」按住此时长后弹出菜单
var MENU_AUTO_CLOSE_MS = 4000;  // 菜单无操作自动收起时间
var TAP_PANEL_MARGIN = 30;      // 点击点与面板的避让边距（像素）

// ============================================================
// 运行状态（脚本内共享，多线程读写）
// ============================================================
var alphaIdx = 0;         // 当前透明度档位下标
var locked = false;       // 「卡画面」是否处于锁定
var lockRunGen = 0;       // 卡画面锁定循环编号，用于作废旧请求
var lockWorker = null;    // 卡画面专用串行线程
var exiting = false;      // 正在退出：工作线程应尽快收工
var stopping = false;     // 用户已点退出：所有 safe 回调立即失效
var count = 0;            // 卡帧成功次数
var lockCount = 0;        // 卡画面使用次数
var lastJump = 0;         // 上次跳转无障碍设置的时间

// ============================================================
// 悬浮窗权限
// ============================================================
var canDraw = true;
try {
  canDraw = android.provider.Settings.canDrawOverlays(context);
} catch (e) {}
if (!canDraw) {
  app.startActivity({
    action: "android.settings.action.MANAGE_OVERLAY_PERMISSION",
    data: "package:" + context.getPackageName()
  });
  toast("请先开启悬浮窗权限，开启后重新运行脚本");
  exit();
}

// ============================================================
// 读取已保存的设置（全部带范围校验，不合法的值回退默认）
// ============================================================
var store = null;
try {
  store = storages.create("pcr_kazhen");

  var savedAlpha = store.get("alphaIdx", 0);
  if (typeof savedAlpha === "number" && savedAlpha >= 0 && savedAlpha < ALPHAS.length) {
    alphaIdx = savedAlpha;
  }

  var savedHold = store.get("HOLD_MS", HOLD_MS);
  if (typeof savedHold === "number" && savedHold >= HOLD_MIN && savedHold <= HOLD_MAX) {
    HOLD_MS = savedHold;
  }

  var savedOverlap = store.get("OVERLAP_MS", OVERLAP_MS);
  if (typeof savedOverlap === "number" && savedOverlap >= OVERLAP_MIN && savedOverlap <= OVERLAP_MAX) {
    OVERLAP_MS = savedOverlap;
  }

  var savedTapX = store.get("TAP_X", TAP_X);
  if (typeof savedTapX === "number" && savedTapX >= 0 && savedTapX <= 1) {
    TAP_X = savedTapX;
  }

  var savedTopMargin = store.get("TOP_MARGIN", TOP_MARGIN);
  if (typeof savedTopMargin === "number" && savedTopMargin >= 0) {
    TOP_MARGIN = savedTopMargin;
  }
} catch (e) {}

// ============================================================
// 屏幕与布局
// ============================================================
var density = context.getResources().getDisplayMetrics().density;

function dp(v) {
  return v * density;
}

function getLandscapeSize() {
  var size = new android.graphics.Point();
  context.getSystemService(android.content.Context.WINDOW_SERVICE)
    .getDefaultDisplay().getRealSize(size);
  return {
    W: Math.max(size.x, size.y),
    H: Math.min(size.x, size.y)
  };
}

var xml = [
  "<horizontal id='root' padding='4' gravity='center_vertical'>",
  "<text id='drag' text='≡' w='26dp' h='44dp' margin='2' gravity='center' textColor='#D9588F' textSize='20sp' textStyle='bold'/>",
  "<text id='freeze' text='卡帧' w='58dp' h='44dp' margin='2' gravity='center' textColor='#FFFFFF' textSize='16sp' textStyle='bold'/>",
  "<text id='lock' text='卡画面' w='68dp' h='44dp' margin='2' gravity='center' textColor='#0B4A52' textSize='15sp' textStyle='bold'/>",
  "</horizontal>"
].join("");

var w = floaty.window(xml);
var sz0 = getLandscapeSize();
w.setPosition(40, sz0.H * 0.6);

// ============================================================
// 配色（粉蓝糖果）
// ============================================================
// 圆角背景：可选上下渐变（color2）和描边（stroke）；渐变创建失败时退回纯色
function makeShape(color, r, color2, stroke) {
  var gd = null;
  if (color2) {
    try {
      gd = new android.graphics.drawable.GradientDrawable(
        android.graphics.drawable.GradientDrawable.Orientation.TOP_BOTTOM,
        [android.graphics.Color.parseColor(color), android.graphics.Color.parseColor(color2)]);
    } catch (e) {
      gd = null;
    }
  }
  if (!gd) {
    gd = new android.graphics.drawable.GradientDrawable();
    gd.setColor(android.graphics.Color.parseColor(color));
  }
  gd.setCornerRadius(dp(r));
  if (stroke) {
    try { gd.setStroke(Math.round(dp(1.5)), android.graphics.Color.parseColor(stroke)); } catch (e) {}
  }
  return gd;
}

var bgRoot = makeShape("#F5FFF7FB", 16, null, "#FFB8D4");
var bgDrag = makeShape("#FFE3EE", 11, null, null);
var bgFreeze = makeShape("#FF8DBB", 11, "#E8498C", "#FFFFFF");
var bgFreezeDown = makeShape("#E8498C", 11, "#C42F75", "#FFFFFF");
var bgLock = makeShape("#9AE8E4", 11, "#4FC4CB", "#FFFFFF");

// ============================================================
// 面板显示
// ============================================================
function applyAlpha() {
  ui.run(function () {
    try { w.root.setAlpha(ALPHAS[alphaIdx]); } catch (e) { console.error("setAlpha: " + e); }
  });
}

ui.run(function () {
  w.root.setBackground(bgRoot);
  w.drag.setBackground(bgDrag);
  w.freeze.setBackground(bgFreeze);
  w.lock.setBackground(bgLock);
});
applyAlpha();
installDiagFocusObserver();

// 点「≡」调透明度：每点一下降一档（1.0 → 0.7 → 0.45 → 0.25 → 1.0）
function cycleAlpha() {
  alphaIdx = (alphaIdx + 1) % ALPHAS.length;
  applyAlpha();
  try { if (store) store.put("alphaIdx", alphaIdx); } catch (e) {}
}

// 「卡画面」键文字：没用过时只显示文字；用过之后上面一行是次数
function setLockLabel(label) {
  ui.run(function () {
    try {
      if (lockCount <= 0) {
        w.lock.setText(label);
      } else {
        var html = "<big>" + lockCount + "</big><br><small>" + label + "</small>";
        w.lock.setText(android.text.Html.fromHtml(html));
      }
    } catch (e) {
      try {
        w.lock.setText(lockCount > 0 ? (lockCount + "\n" + label) : label);
      } catch (e2) {}
    }
  });
}

// ============================================================
// 非阻塞焦点诊断：只写入内存环形缓冲区，手动长按卡帧键时才输出
// 不等待 Android 焦点回调；释放前的窗口焦点即时读取用于标记本轮是否确认
// ============================================================
var DIAG_CAPACITY = 1600;
var diagEvents = new Array(DIAG_CAPACITY);
var diagEventSeq = new java.util.concurrent.atomic.AtomicLong(0);
var diagCycleSeq = new java.util.concurrent.atomic.AtomicLong(0);
var diagRecordAttempts = new java.util.concurrent.atomic.AtomicLong(0);
var diagRecordSuccesses = new java.util.concurrent.atomic.AtomicLong(0);
var diagRecordErrors = new java.util.concurrent.atomic.AtomicLong(0);
var diagFocusProbeAttempts = new java.util.concurrent.atomic.AtomicLong(0);
var diagFocusProbeSuccesses = new java.util.concurrent.atomic.AtomicLong(0);
var diagFocusProbeErrors = new java.util.concurrent.atomic.AtomicLong(0);
var diagFocusProbeLastState = new java.util.concurrent.atomic.AtomicInteger(-1);
var diagRecordLastError = "none";
var diagRecordOverwrites = new java.util.concurrent.atomic.AtomicLong(0);
var diagCycleEndCount = new java.util.concurrent.atomic.AtomicLong(0);
var diagFocusObserver = null;
var diagFocusListener = null;
function diagRecord(eventName, detail, cycleId) {
  diagRecordAttempts.incrementAndGet();
  try {
    var seq=diagEventSeq.getAndIncrement();
    if(seq>=DIAG_CAPACITY)diagRecordOverwrites.incrementAndGet();
    var th=java.lang.Thread.currentThread();
    diagEvents[seq%DIAG_CAPACITY]={seq:seq,ns:java.lang.System.nanoTime(),cycle:cycleId==null?-1:cycleId,thread:"tid="+th.getId()+" name="+th.getName(),event:String(eventName),detail:detail==null?"":String(detail)};
    diagRecordSuccesses.incrementAndGet();
  }catch(e){diagRecordErrors.incrementAndGet();try{diagRecordLastError=String(e);}catch(ignore){diagRecordLastError="unprintable diagnostic error";}}
}
function diagRecordCycle(cycleId,eventName,detail){diagRecord(eventName,detail,cycleId);}
function dumpFocusDiagnostics() {
  try {
    var endSeq=diagEventSeq.get(),startSeq=Math.max(0,endSeq-DIAG_CAPACITY),rows=[],gaps=0;
    for(var i=startSeq;i<endSeq;i++){var item=diagEvents[i%DIAG_CAPACITY];if(item&&item.seq===i)rows.push(item);else gaps++;}
    console.log("========== 卡帧焦点诊断开始：最近 "+rows.length+" 条 / 总事件 "+endSeq+" ==========");
    console.log("[KZ-DIAG-SYSTEM] attempts="+diagRecordAttempts.get()+" successes="+diagRecordSuccesses.get()+" errors="+diagRecordErrors.get()+" overwrites="+diagRecordOverwrites.get()+" exportExpected="+(endSeq-startSeq)+" exportActual="+rows.length+" exportGaps="+gaps+" cycleEnds="+diagCycleEndCount.get()+" focusProbeAttempts="+diagFocusProbeAttempts.get()+" focusProbeSuccesses="+diagFocusProbeSuccesses.get()+" focusProbeErrors="+diagFocusProbeErrors.get()+" focusProbeLastState="+diagFocusProbeLastState.get()+" lastRecordError="+diagRecordLastError);
    if(rows.length){var baseNs=rows[0].ns;for(var j=0;j<rows.length;j++){var x=rows[j];console.log("[KZ-DIAG] +"+((x.ns-baseNs)/1e6).toFixed(3)+"ms seq="+x.seq+" cycle="+x.cycle+" "+x.thread+" "+x.event+(x.detail?" | "+x.detail:""));}}
    console.log("========== 卡帧焦点诊断结束 ==========");
  }catch(e){console.error("输出卡帧诊断失败: "+e);}
}
function installDiagFocusObserver() {
  // 只监听悬浮窗自身窗口焦点，不代表游戏窗口或游戏渲染状态。
  ui.run(function(){
    try{
      var observer=w.root.getViewTreeObserver();
      diagFocusListener=new android.view.ViewTreeObserver.OnWindowFocusChangeListener({
        onWindowFocusChanged:function(hasFocus){diagRecord(hasFocus?"floating-window-focus-gain":"floating-window-focus-loss","hasFocus="+hasFocus);}
      });
      observer.addOnWindowFocusChangeListener(diagFocusListener);
      diagFocusObserver=observer;
      diagRecord("focus-observer-installed","floating-window only");
    }catch(e){diagRecord("focus-observer-install-error",e);console.error("焦点诊断监听安装失败: "+e);}
  });
}
diagRecord("diagnostic-script-start","baseline SHA 94c444a145f9f836d5b861978c5664e71714bff3");
// ============================================================
// 焦点控制
// ============================================================
// 异步还焦点（不等待结果），用于出错兜底
function focusOff() {
  ui.run(function () {
    try { w.disableFocus(); } catch (e) { console.error("disableFocus: " + e); }
  });
}

// 卡帧循环专用：在界面线程请求焦点，并等它真正执行完（最多 UI_WAIT_MS）。返回 true 表示成功
function focusOnForCycle(myGen, cycleId) {
  if (exiting || myGen !== gen) {diagRecordCycle(cycleId, "requestFocus-abort-before-submit","exiting="+exiting+" genMatch="+(myGen===gen));return false;}
  diagRecordCycle(cycleId, "requestFocus-submit","thread=cycle");
  if (DEBUG) mark("onReq");
  var s = new java.util.concurrent.Semaphore(0);
  var runOk = false;
  try {
    ui.run(function () {
      try {
        diagRecordCycle(cycleId, "requestFocus-ui-enter","genMatch="+(myGen===gen));
        if (exiting || myGen !== gen) {diagRecordCycle(cycleId, "requestFocus-ui-skip","stale or exiting");return;}
        if (DEBUG) mark("onRun");
        try {
          diagFocusProbeAttempts.incrementAndGet();
          var beforeRequestFocus = !!w.root.hasWindowFocus();
          diagFocusProbeSuccesses.incrementAndGet();
          diagFocusProbeLastState.set(beforeRequestFocus ? 1 : 0);
          diagRecordCycle(cycleId, "requestFocus-window-state-before","hasWindowFocus="+beforeRequestFocus);
        } catch (focusErrBefore) {
          diagFocusProbeErrors.incrementAndGet();
          diagFocusProbeLastState.set(-1);
          diagRecordCycle(cycleId, "requestFocus-window-state-before-error",focusErrBefore);
        }
        w.requestFocus();
        runOk = true;
        diagRecordCycle(cycleId, "requestFocus-call-return","runOk=true");
        try {
          diagFocusProbeAttempts.incrementAndGet();
          var afterRequestFocus = !!w.root.hasWindowFocus();
          diagFocusProbeSuccesses.incrementAndGet();
          diagFocusProbeLastState.set(afterRequestFocus ? 1 : 0);
          diagRecordCycle(cycleId, "requestFocus-window-state-after","hasWindowFocus="+afterRequestFocus);
        } catch (focusErrAfter) {
          diagFocusProbeErrors.incrementAndGet();
          diagFocusProbeLastState.set(-1);
          diagRecordCycle(cycleId, "requestFocus-window-state-after-error",focusErrAfter);
        }
        if (DEBUG) mark("onDone");
      } catch (e) {
        console.error("focusOn UI 异常: " + e);
      } finally {
        s.release();
      }
    });
  } catch (e) {
    console.error("提交 requestFocus 失败: " + e);
    return false;
  }
  var acquired = false;
  try {
    acquired = s.tryAcquire(UI_WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS);
  } catch (e) {
    if (!exiting) console.error("等待 requestFocus 中断: " + e);
  }
  diagRecordCycle(cycleId, "requestFocus-wait-result","acquired="+acquired+" runOk="+runOk);
  if (!acquired) console.warn("requestFocus UI 执行超时 " + UI_WAIT_MS + "ms，本轮判为无效");
  return acquired && runOk;
}

// 卡帧循环专用：释放焦点前即时核验悬浮窗窗口焦点，再执行释放。全程不等待焦点回调。
function focusOffForCycle(myGen, cycleId) {
  diagRecordCycle(cycleId, "disableFocus-submit","thread=cycle genMatch="+(myGen===gen));
  if (DEBUG) mark("offReq");
  var s = new java.util.concurrent.Semaphore(0);
  var runOk = false;
  var focusStateKnown = false;
  var focusConfirmed = false;
  try {
    ui.run(function () {
      try {
        diagRecordCycle(cycleId, "disableFocus-ui-enter","genMatch="+(myGen===gen)+" locked="+locked);
        if (myGen !== gen && !exiting) {diagRecordCycle(cycleId, "disableFocus-ui-skip","stale generation");return;}
        // 在释放焦点之前，读取悬浮窗当前真实窗口焦点状态。
        // 这是一次即时读取，不等待回调，也不改变原有并行时序。
        try {
          diagFocusProbeAttempts.incrementAndGet();
          focusConfirmed = !!w.root.hasWindowFocus();
          focusStateKnown = true;
          diagFocusProbeSuccesses.incrementAndGet();
          diagFocusProbeLastState.set(focusConfirmed ? 1 : 0);
          diagRecordCycle(cycleId, "pre-disable-window-focus-state",
            "known=true hasWindowFocus="+focusConfirmed);
        } catch (focusErr) {
          focusStateKnown = false;
          focusConfirmed = false;
          diagFocusProbeErrors.incrementAndGet();
          diagFocusProbeLastState.set(-1);
          diagRecordCycle(cycleId, "pre-disable-window-focus-state-error",focusErr);
        }
        if (DEBUG) mark("offRun");
        if (!locked) {
          w.disableFocus();
          diagRecordCycle(cycleId, "disableFocus-call-return","called=true");
          try {
            diagFocusProbeAttempts.incrementAndGet();
            var afterDisableFocus = !!w.root.hasWindowFocus();
            diagFocusProbeSuccesses.incrementAndGet();
            diagFocusProbeLastState.set(afterDisableFocus ? 1 : 0);
            diagRecordCycle(cycleId, "disableFocus-window-state-after","hasWindowFocus="+afterDisableFocus);
          } catch (focusErrAfterOff) {
            diagFocusProbeErrors.incrementAndGet();
            diagFocusProbeLastState.set(-1);
            diagRecordCycle(cycleId, "disableFocus-window-state-after-error",focusErrAfterOff);
          }
        }
        else {diagRecordCycle(cycleId, "disableFocus-skipped-locked","locked=true");}
        runOk = true;
        if (DEBUG) mark("offDone");
      } catch (e) {
        console.error("focusOff UI 异常: " + e);
      } finally {
        s.release();
      }
    });
  } catch (e) {
    console.error("提交 disableFocus 失败: " + e);
    return false;
  }
  var acquired = false;
  try {
    acquired = s.tryAcquire(UI_WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS);
  } catch (e) {
    if (!exiting) console.error("等待 disableFocus 中断: " + e);
  }
  diagRecordCycle(cycleId, "disableFocus-wait-result",
    "acquired="+acquired+" runOk="+runOk+
    " focusStateKnown="+focusStateKnown+" focusConfirmed="+focusConfirmed+
    " probeAttempts="+diagFocusProbeAttempts.get()+
    " probeSuccesses="+diagFocusProbeSuccesses.get()+
    " probeErrors="+diagFocusProbeErrors.get()+
    " recordAttempts="+diagRecordAttempts.get()+
    " recordSuccesses="+diagRecordSuccesses.get()+
    " recordErrors="+diagRecordErrors.get()+
    " lastProbeState="+diagFocusProbeLastState.get()+
    " lastRecordError="+diagRecordLastError);
  if (!acquired) console.warn("disableFocus UI 执行超时 " + UI_WAIT_MS + "ms，本轮判为无效");
  if (acquired && runOk && (!focusStateKnown || !focusConfirmed)) {
    console.warn("本轮未确认悬浮窗在释放前持有窗口焦点，已标记为无效");
  }
  return acquired && runOk && focusStateKnown && focusConfirmed;
}

// 「卡画面」专用：提交一个焦点请求，并等待 UI 线程实际执行完毕，避免请求积压。
// 不放弃仍在队列中的请求；分段等待，解锁/退出时可打断。
// 返回 true 表示本次焦点确实抢到了。
function focusOnIfLocked(myLockGen) {
  var s = new java.util.concurrent.Semaphore(0);
  var completed = false;
  var succeeded = false;
  var timedOut = false;
  var waitStart = java.lang.System.nanoTime();

  ui.run(function () {
    try {
      if (!exiting && locked && myLockGen === lockRunGen) {
        w.requestFocus();
        succeeded = true;
      }
    } catch (e) {
      console.error("requestFocus: " + e);
    } finally {
      completed = true;
      try { s.release(); } catch (e) {}
    }
  });

  while (!exiting && locked && myLockGen === lockRunGen) {
    try {
      if (s.tryAcquire(100, java.util.concurrent.TimeUnit.MILLISECONDS)) break;
      if (!timedOut && java.lang.System.nanoTime() - waitStart >= LOCK_FOCUS_WARN_MS * 1000000) {
        timedOut = true;
        console.warn("卡画面焦点请求等待超过 " + LOCK_FOCUS_WARN_MS + "ms，继续等待同一请求");
      }
    } catch (e) {
      return false;
    }
  }
  return completed && succeeded;
}

// ============================================================
// 点击暂停框外的空白处
// ============================================================
// 提高当前线程优先级（失败也没关系）
function boost() {
  try {
    android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_DISPLAY);
  } catch (e) {}
}

// 点击位置：提前算好，卡帧时不再现算；正好压在自己的面板上时，改点屏幕底部
var tapX = 0;
var tapY = TOP_MARGIN;

function refreshTapPoint() {
  try {
    var s = getLandscapeSize();
    var x = s.W * TAP_X;
    var y = TOP_MARGIN;
    var px = w.getX(), py = w.getY();
    var pw = w.getWidth(), ph = w.getHeight();
    if (x > px - TAP_PANEL_MARGIN && x < px + pw + TAP_PANEL_MARGIN &&
        y > py - TAP_PANEL_MARGIN && y < py + ph + TAP_PANEL_MARGIN) {
      y = s.H - 10;
    }
    tapX = x;
    tapY = y;
  } catch (e) {
    console.error("计算点击位置失败: " + e);
  }
}
refreshTapPoint();
setTimeout(refreshTapPoint, 800);   // 悬浮窗完成布局后再校准一次

// 点击一次。返回 true 表示点击已发出且 press 未报告失败。
var lastTapMs = 0;
var lastTapOk = false;

function tapBlank(cycleId) {
  var t0 = java.lang.System.nanoTime();
  diagRecordCycle(cycleId, "tapBlank-enter","x="+tapX+" y="+tapY);
  try {
    if (!auto.service) {
      diagRecordCycle(cycleId, "tapBlank-no-accessibility","auto.service=false");
      console.warn("无障碍服务已断开，本轮未点击");
      return false;
    }

    if (DEBUG) mark("tapStart");

    diagRecordCycle(cycleId, "press-call-start","x="+tapX+" y="+tapY+" accessibility=true");
    var tapResult = press(tapX, tapY, 1);
    diagRecordCycle(cycleId, "press-return","result="+tapResult);
    if (DEBUG) mark("tapEnd");
    // 只有明确返回 false 才判点击失败
    return tapResult !== false;

  } catch (e) {
    diagRecordCycle(cycleId, "press-exception",e);
    console.error("点击失败: " + e);
    return false;
  } finally {
    lastTapMs = (java.lang.System.nanoTime() - t0) / 1e6;
    diagRecordCycle(cycleId, "tapBlank-exit","durationMs="+lastTapMs.toFixed(3));
  }
}
// ============================================================
// 诊断统计与时间线（DEBUG = true 时才会用到）
// ============================================================
// 每 50 次输出一行统计
var st = { n: 0, tapSum: 0, tapMax: 0, totSum: 0, totMax: 0, slow: 0 };

function record(tapMs, totMs) {
  st.n++;
  st.tapSum += tapMs;
  st.totSum += totMs;
  if (tapMs > st.tapMax) st.tapMax = tapMs;
  if (totMs > st.totMax) st.totMax = totMs;
  if (tapMs > 30) st.slow++;
  if (st.n >= 50) {
    console.log("近50次：点击耗时 平均" + Math.round(st.tapSum / st.n) + "ms 最大" + st.tapMax +
      "ms，超过30ms的有" + st.slow + "次；整轮 平均" + Math.round(st.totSum / st.n) +
      "ms 最大" + st.totMax + "ms");
    st = { n: 0, tapSum: 0, tapMax: 0, totSum: 0, totMax: 0, slow: 0 };
  }
}

// 逐步时间线：纳秒计时，输出时换算成「相对本轮开始」的毫秒数
var tl = null;

function mark(k) {
  if (tl) tl[k] = java.lang.System.nanoTime();
}

function relMs(k) {
  if (!tl || tl[k] === undefined) return "-";
  return ((tl[k] - tl.t0) / 1e6).toFixed(1);
}

function printTimeline(n, totMs) {
  var extra = "";
  if (tl) {
    if (tl.tapEnd !== undefined && tl.offRun !== undefined && tl.tapEnd > tl.offRun) {
      extra += " ｜ ⚠点击返回晚于失焦（HOLD_MS/OVERLAP_MS 偏小或 UI 忙）";
    } else if (tl.onRun !== undefined && tl.tapEnd !== undefined && tl.onRun > tl.tapEnd) {
      extra += " ｜ ⚠焦点生效晚于点击返回（OVERLAP_MS 偏小或 UI 忙）";
    }
    if (tl.tapFire !== undefined && tl.tapStart !== undefined) {
      extra += " ｜ 点击线程唤醒" + ((tl.tapStart - tl.tapFire) / 1e6).toFixed(1) + "ms";
    }
  }
  console.log("第" + n + "次 整轮" + totMs + "ms ｜ 点击 发起" + relMs("tapStart") + " 返回" + relMs("tapEnd") +
    " ｜ 请求焦点 调用" + relMs("onReq") + " UI执行" + relMs("onRun") + " 完成" + relMs("onDone") +
    " ｜ 释放焦点 调用" + relMs("offReq") + " UI执行" + relMs("offRun") + " 完成" + relMs("offDone") +
    " ｜ 等到点击线程结束" + relMs("tapJoin") + extra);
}

// ============================================================
// 点击线程（OVERLAP_MS >= 0 时与焦点操作并行）
// ============================================================
var tapSem = new java.util.concurrent.Semaphore(0);
var tapDone = new java.util.concurrent.Semaphore(0);
var tapGen = 0;            // 点击线程代际：重启后旧线程立即失效
var tapWorker = null;
var tapJobActive = false;  // 是否有一轮点击任务待执行/执行中
var tapJobGen = 0;
var tapJobCycleId = -1;         // 当前点击任务所属代际
var tapJobStart = 0;

function startTapWorker() {
  var myGen = ++tapGen;
  tapJobActive = false;
  tapJobStart = 0;

  tapWorker = threads.start(function () {
    boost();

    while (!exiting && myGen === tapGen) {
      try {
        tapSem.acquire();

        if (exiting || myGen !== tapGen) break;

        tapSem.drainPermits();
        diagRecordCycle(tapJobCycleId,"tap-worker-wake","jobActive="+tapJobActive+" jobGenMatch="+(tapJobGen===myGen));
        if (!tapJobActive || tapJobGen !== myGen) continue;
        // 点击函数只返回结果，不直接改共享的 lastTapOk
        var jobCycleId=tapJobCycleId;
        var tapOk=tapBlank(jobCycleId);
        diagRecordCycle(jobCycleId,"tap-worker-result","tapOk="+tapOk+" currentGen="+(myGen===tapGen));
        // 只有当前代、当前任务仍有效时，才提交结果
        if (!exiting &&
            myGen === tapGen &&
            tapJobGen === myGen &&
            tapJobActive) {

          lastTapOk = tapOk;

          // 先释放完成信号，再清除忙碌状态
          tapDone.release();
          tapJobActive = false;
          tapJobStart = 0;
        }

      } catch (err) {
        var je = err && err.javaException;

        if (exiting ||
            (je && je instanceof java.lang.InterruptedException)) {
          break;
        }

        console.error("点击线程出错: " + err);

        if (myGen === tapGen &&
            tapJobGen === myGen &&
            tapJobActive) {

          lastTapOk = false;
          tapDone.release();
          tapJobActive = false;
          tapJobStart = 0;
        }
      }
    }
  });
}
startTapWorker();

// ============================================================
// 一轮卡帧：关暂停页 → 失焦 → 还焦点。返回 true 表示本轮完整完成
// ============================================================
function doCycle(myGen) {
  var diagnosticCycle=diagCycleSeq.incrementAndGet(),t0c=java.lang.System.nanoTime();
  var cycleOk=false,endReason="unexpected-exit",holdMs=HOLD_MS,overlapMs=OVERLAP_MS;
  if(DEBUG)tl={t0:t0c};lastTapMs=0;lastTapOk=false;
  diagRecordCycle(diagnosticCycle,"cycle-start","id="+diagnosticCycle+" genMatch="+(myGen===gen));
  try {
    if(exiting||myGen!==gen){endReason=exiting?"exiting-before-start":"stale-generation-before-start";return false;}
    cycleOk=true;
    if(overlapMs>=0){
      tapDone.drainPermits();tapSem.drainPermits();tapJobGen=tapGen;tapJobCycleId=diagnosticCycle;tapJobActive=true;tapJobStart=java.lang.System.nanoTime();if(DEBUG)mark("tapFire");
      diagRecordCycle(diagnosticCycle,"tap-job-submit","tapGen="+tapJobGen);tapSem.release();
      if(DEBUG)mark("tapLaunch");if(overlapMs>0)sleep(overlapMs);
      if(exiting||myGen!==gen){cycleOk=false;endReason=exiting?"exiting-after-tap-submit":"stale-generation-after-tap-submit";return false;}
      var onOk=focusOnForCycle(myGen,diagnosticCycle);if(!onOk){cycleOk=false;endReason="request-focus-failed";}if(onOk)sleep(holdMs);
      var offOk=focusOffForCycle(myGen,diagnosticCycle);if(!offOk){cycleOk=false;if(endReason==="unexpected-exit")endReason="disable-focus-failed";}
      var tapWaitOk=false;try{tapWaitOk=tapDone.tryAcquire(TAP_WAIT_MS,java.util.concurrent.TimeUnit.MILLISECONDS);}catch(e){diagRecordCycle(diagnosticCycle,"tap-wait-exception",e);if(!exiting)console.error("等待点击线程失败: "+e);}
      if(DEBUG)mark("tapJoin");diagRecordCycle(diagnosticCycle,"tap-wait-result","tapWaitOk="+tapWaitOk+" lastTapOk="+lastTapOk);
      if(!tapWaitOk){cycleOk=false;if(endReason==="unexpected-exit")endReason="tap-thread-timeout";if(!exiting&&myGen===gen)console.warn("点击线程等待超过 "+TAP_WAIT_MS+"ms，本轮判为无效");}
      if(!lastTapOk){cycleOk=false;if(endReason==="unexpected-exit")endReason="tap-reported-failure";}
    }else{
      if(!tapBlank(diagnosticCycle)){cycleOk=false;endReason="direct-tap-failed";return false;}
      if(exiting||myGen!==gen){cycleOk=false;endReason=exiting?"exiting-before-focus":"stale-generation-before-focus";return false;}
      var directOnOk=focusOnForCycle(myGen,diagnosticCycle);if(directOnOk)sleep(holdMs);
      var directOffOk=focusOffForCycle(myGen,diagnosticCycle);cycleOk=directOnOk&&directOffOk;
      if(!directOnOk)endReason="request-focus-failed";else if(!directOffOk)endReason="disable-focus-failed";
    }
    if(DEBUG&&!exiting&&myGen===gen&&tl){var roundMs=(java.lang.System.nanoTime()-tl.t0)/1e6;record(lastTapMs,(java.lang.System.nanoTime()-t0c)/1e6);var n=count+1;if(n<=5||roundMs>SLOW_MS||lastTapMs>30)printTimeline(n,roundMs.toFixed(1));}
    if(cycleOk)endReason="completed";return cycleOk;
  }catch(cycleError){cycleOk=false;endReason="exception";diagRecordCycle(diagnosticCycle,"cycle-exception",cycleError);throw cycleError;}
  finally{diagCycleEndCount.incrementAndGet();diagRecordCycle(diagnosticCycle,"cycle-end","cycleOk="+cycleOk+" reason="+endReason+" exiting="+exiting+" genMatch="+(myGen===gen)+" lastTapOk="+lastTapOk+" lastTapMs="+lastTapMs.toFixed(3));}
}

// ============================================================
// 主工作线程：点击「卡帧」只是放一个信号，真正执行在这里串行进行
// ============================================================
var sem = new java.util.concurrent.Semaphore(0);
var gen = 0;               // 主线程代际：监视器重启后旧线程立即失效
var cycleStart = 0;        // 本轮卡帧开始时间（纳秒），0 表示空闲
var worker = null;
var busy = false;          // 一轮卡帧进行中，忽略新的卡帧请求
var recovering = false;    // 监视器重建线程期间，封锁卡帧入口
var lockTapBusy = false;   // 卡画面启动点击期间，禁止另一路点击并发
var lockTapStart = 0;      // 本次启动点击的开始时间（纳秒），供监视器判断是否卡住
var lockTapGen = 0;        // 启动点击的编号：被监视器复位后，旧线程不会误清新状态

// 统一失效恢复时的信号清理。只在旧任务已被 generation 作废后调用。
function drainCycleSignals() {
  try { sem.drainPermits(); } catch (e) {}
  try { tapSem.drainPermits(); } catch (e) {}
  try { tapDone.drainPermits(); } catch (e) {}
  tapJobActive = false;
  tapJobStart = 0;
}

function startWorker() {
  var myGen = ++gen;
  worker = threads.start(function () {
    boost();
    while (!exiting && myGen === gen) {
      try {
        sem.acquire();
        if (exiting) break;
        if (myGen !== gen) {
          // 旧代线程已失效，不把它拿到的唤醒许可转交给新线程
          break;
        }
        sem.drainPermits();
        if (!locked) {
          var cycleOk = false;
          cycleStart = java.lang.System.nanoTime();
          try {
            cycleOk = doCycle(myGen);
          } finally {
            if (myGen === gen) cycleStart = 0;
          }
          if (exiting || myGen !== gen) break;
          if (cycleOk) {
            count++;
            ui.run(function () {
              if (!exiting) w.freeze.setText("" + count);
            });
          } else {
            console.warn("本轮未完整完成，不计入成功次数");
            focusOff();
          }
        }
        sem.drainPermits();
        if (myGen === gen) busy = false;
      } catch (err) {
        var je = err && err.javaException;
        if (exiting || (je && je instanceof java.lang.InterruptedException)) break;
        console.error("卡帧出错: " + err);
        if (myGen === gen) {
          busy = false;
          cycleStart = 0;
          // 异常退出本轮后，清除主线程残留唤醒许可，避免空转重进
          try { sem.drainPermits(); } catch (e) {}
        }
        if (myGen === gen || exiting) focusOff();
      }
    }
  });
}
startWorker();

// ============================================================
// 事件回调
// ============================================================
// 回调统一包一层：任何意外错误只写日志，不会让脚本中断
function safe(name, fn) {
  return function () {
    if (stopping || exiting) return;   // 已退出：所有事件回调直接失效
    try {
      return fn.apply(this, arguments);
    } catch (e) {
      console.error(name + " 出错: " + e);
    }
  };
}

w.freeze.setOnTouchListener(safe("卡帧按下", function (v, e) {
  var a = e.getAction();
  if (a == ACTION_DOWN) w.freeze.setBackground(bgFreezeDown);
  else if (a == ACTION_UP || a == ACTION_CANCEL) w.freeze.setBackground(bgFreeze);
  return false;
}));

// 检查无障碍；没开就跳转到设置页（2 秒内只跳一次）
function ensureAccessibility() {
  var ok = false;
  try { ok = !!auto.service; } catch (e) { ok = false; }
  if (ok) return true;
  var now = new Date().getTime();
  if (now - lastJump > 2000) {
    lastJump = now;
    toast("请在无障碍设置里找到本应用并打开，然后回到游戏");
    try {
      app.startActivity({ action: "android.settings.ACCESSIBILITY_SETTINGS" });
    } catch (e) {
      console.error("无法打开无障碍设置: " + e);
      toast("请手动到「设置 > 无障碍」里开启本应用");
    }
  }
  return false;
}

w.freeze.click(safe("卡帧点击", function () {
  diagRecord("freeze-button-click","recovering="+recovering+" locked="+locked+" busy="+busy+" lockTapBusy="+lockTapBusy+" tapJobActive="+tapJobActive);
  if (!ensureAccessibility()) return;
  if (recovering || locked || busy || lockTapBusy || tapJobActive) return;
  busy = true;
  try {
    sem.release();
  } catch (e) {
    busy = false;
    throw e;
  }
}));

// 长按「卡帧」：先输出最近的诊断记录，再按原逻辑清零计数
w.freeze.on("long_click", safe("长按卡帧", function (e) {
  if (e) e.consumed = true;
  diagRecord("manual-diagnostic-dump", "cycle="+diagCycleSeq.get()+" count="+count);
  dumpFocusDiagnostics();
  count = 0;
  ui.run(function () { w.freeze.setText("卡帧"); });
}));

// ============================================================
// 参数对话框：整串必须符合格式和范围，否则不保存
// ============================================================
var openTuneDialog = safe("调", function () {
  var view = ui.inflate(
    "<vertical padding='16'>" +
    "<text text='HOLD_MS（每次失焦保持的毫秒数，范围 " + HOLD_MIN + "~" + HOLD_MAX + "）' textSize='14sp' textColor='#333333'/>" +
    "<input id='holdInput' inputType='numberSigned' marginTop='4'/>" +
    "<text text='OVERLAP_MS（点击与失焦的先后，范围 " + OVERLAP_MIN + "~" + OVERLAP_MAX + "；0=同时，-1=点击完成后再失焦，大于0=点击开始后再等这么多毫秒）' textSize='14sp' marginTop='12' textColor='#333333'/>" +
    "<input id='overlapInput' inputType='numberSigned' marginTop='4'/>" +
    "<text text='TAP_X（点击横坐标：屏幕宽度比例，0~1，0为最左，1为最右）' textSize='14sp' marginTop='12' textColor='#333333'/>" +
    "<input id='tapXInput' inputType='numberDecimal' marginTop='4'/>" +
    "<text text='TOP_MARGIN（点击纵坐标：距屏幕顶部像素，0为顶部）' textSize='14sp' marginTop='12' textColor='#333333'/>" +
    "<input id='topMarginInput' inputType='number' marginTop='4'/>" +
    "</vertical>", null, false);

  view.holdInput.setText("" + HOLD_MS);
  view.overlapInput.setText("" + OVERLAP_MS);
  view.tapXInput.setText("" + TAP_X);
  view.topMarginInput.setText("" + TOP_MARGIN);

  dialogs.build({
    title: "调整卡帧参数",
    customView: view,
    positive: "保存",
    negative: "取消"
  }).on("positive", function () {
    var hRaw = String(view.holdInput.getText()).trim();
    var oRaw = String(view.overlapInput.getText()).trim();
    var xRaw = String(view.tapXInput.getText()).trim();
    var yRaw = String(view.topMarginInput.getText()).trim();

    var h = parseInt(hRaw, 10);
    var o = parseInt(oRaw, 10);
    var x = parseFloat(xRaw);
    var y = parseInt(yRaw, 10);
    var maxH = getLandscapeSize().H;

    var intRe = /^-?\d+$/;
    var xRe = /^(\d+(\.\d+)?|\.\d+)$/;   // 允许 "0.5" 和 ".5" 两种写法
    var hOk = intRe.test(hRaw) && h >= HOLD_MIN && h <= HOLD_MAX;
    var oOk = intRe.test(oRaw) && o >= OVERLAP_MIN && o <= OVERLAP_MAX;
    var xOk = xRe.test(xRaw) && x >= 0 && x <= 1;
    var yOk = /^\d+$/.test(yRaw) && y >= 0 && y < maxH;

    if (hOk && oOk && xOk && yOk) {
      HOLD_MS = h;
      OVERLAP_MS = o;
      TAP_X = x;
      TOP_MARGIN = y;

      try {
        if (store) {
          store.put("HOLD_MS", HOLD_MS);
          store.put("OVERLAP_MS", OVERLAP_MS);
          store.put("TAP_X", TAP_X);
          store.put("TOP_MARGIN", TOP_MARGIN);
        }
      } catch (e) {}

      // 保存坐标后，立即重新计算实际点击点
      refreshTapPoint();

      toast("已保存：HOLD " + h + "ms，OVERLAP " + o +
        "ms，X " + x + "，Y " + y + "px");
    } else {
      toast("参数无效：HOLD " + HOLD_MIN + "~" + HOLD_MAX +
        "，OVERLAP " + OVERLAP_MIN + "~" + OVERLAP_MAX +
        "，X 0~1，Y 需在屏幕范围内");
    }
  }).show();
});

// ============================================================
// 卡画面：点一下锁定（关暂停页并持续保持失焦），再点一下解锁
// ============================================================
w.lock.click(safe("卡画面", function () {
  // 已锁定时始终允许解锁，避免启动点击异常后无法恢复
  if (locked) {
    locked = false;
    lockRunGen++;
    try { if (lockWorker) lockWorker.interrupt(); } catch (e) {}
    lockWorker = null;
    setLockLabel("卡画面");
    focusOff();
    return;
  }

  // 无障碍没开时同样引导去设置（与「卡帧」一致）
  if (!ensureAccessibility()) return;

  // 卡帧执行中、线程恢复中或卡画面的启动点击尚未结束时，不再发起另一路点击
  if (recovering || busy || lockTapBusy || tapJobActive) return;
  var tapId = ++lockTapGen;
  var myLockGen = ++lockRunGen;
  lockTapBusy = true;
  lockTapStart = java.lang.System.nanoTime();
  locked = true;
  lockCount++;
  setLockLabel("解锁");

  try {
    lockWorker = threads.start(function () {
      try {
        // 先确认启动点击成功，之后才进入持续锁定循环
        if (!tapBlank() || exiting || !locked || myLockGen !== lockRunGen || tapId !== lockTapGen) {
          if (myLockGen === lockRunGen && locked) {
            locked = false;
            lockRunGen++;
            setLockLabel("卡画面");
            focusOff();
          }
          return;
        }

        // 锁定循环：周期性抢占焦点，让游戏一直保持失焦
        while (!exiting && locked && myLockGen === lockRunGen) {
          focusOnIfLocked(myLockGen);
          if (exiting || !locked || myLockGen !== lockRunGen) break;
          java.lang.Thread.sleep(300);
        }
      } catch (e) {
        if (!exiting && myLockGen === lockRunGen) {
          console.error("卡画面线程: " + e);
          locked = false;
          lockRunGen++;
          lockWorker = null;
          setLockLabel("卡画面");
          focusOff();
        }
      } finally {
        if (myLockGen === lockRunGen && !locked) lockWorker = null;
        if (tapId === lockTapGen) {
          lockTapBusy = false;
          lockTapStart = 0;
        }
      }
    });
  } catch (e) {
    console.error("卡画面启动线程失败: " + e);
    if (myLockGen === lockRunGen) {
      locked = false;
      lockRunGen++;
      setLockLabel("卡画面");
      focusOff();
    }
    lockTapBusy = false;
    lockTapStart = 0;
  }
}));

// 长按「卡画面」：清零计数
w.lock.on("long_click", safe("长按卡画面", function (e) {
  if (e) e.consumed = true;
  lockCount = 0;
  setLockLabel(locked ? "解锁" : "卡画面");
}));

// ============================================================
// 退出清理
// ============================================================
function cleanup() {
  if (exiting) return;
  diagRecord("script-cleanup-start","exit cleanup");
  stopping = true;      // 无论是退出键还是音量+停止，都先让回调失效
  exiting = true;
  busy = false;
  lockTapBusy = false;
  lockTapStart = 0;
  locked = false;
  lockRunGen++;
  try { if (lockWorker) lockWorker.interrupt(); } catch (e) {}
  lockWorker = null;
  gen++;
  tapGen++;

  drainCycleSignals();

  // 释放唤醒许可，让等待中的线程有机会检查 exiting 并退出
  try { sem.release(); } catch (e) {}
  try { tapSem.release(); } catch (e) {}
  try { if (worker) worker.interrupt(); } catch (e) {}
  try { if (tapWorker) tapWorker.interrupt(); } catch (e) {}
  cancelPressTimer();
  closeMenuNow();
  try { w.disableFocus(); } catch (e) {}
  diagRecord("script-cleanup-end","threads signaled and focus disabled");
}
events.on("exit", cleanup);

// ============================================================
// 弹出菜单：长按「≡」，「调」「退出」从面板下方（空间不够时从上方）弹出
// ============================================================
var menuWin = null;
var menuClosing = false;
var menuAutoTimer = null;
var menuCloseTimer = null;
var menuPressTimer = null;    // 「≡」长按计时
var menuOpenedByPress = false; // 本次按压是否已经弹出过菜单

function clearMenuTimer() {
  if (menuAutoTimer) {
    clearTimeout(menuAutoTimer);
    menuAutoTimer = null;
  }
  if (menuCloseTimer) {
    clearTimeout(menuCloseTimer);
    menuCloseTimer = null;
  }
}

function cancelPressTimer() {
  if (menuPressTimer) {
    clearTimeout(menuPressTimer);
    menuPressTimer = null;
  }
}

// 单个按钮弹出：从略偏的位置缩放浮现，末尾带一点回弹
function popItem(v, baseX, baseY, fromDy, delay) {
  v.setTranslationX(baseX);
  v.setTranslationY(baseY + fromDy);
  v.setScaleX(0.3);
  v.setScaleY(0.3);
  v.setAlpha(0);
  v.animate().translationY(baseY).scaleX(1).scaleY(1).alpha(1)
    .setStartDelay(delay).setDuration(320)
    .setInterpolator(new android.view.animation.OvershootInterpolator(2.2)).start();
}

// 单个按钮收起：缩小并淡出
function shrinkItem(v, delay) {
  v.animate().scaleX(0.3).scaleY(0.3).alpha(0)
    .setStartDelay(delay).setDuration(160)
    .setInterpolator(new android.view.animation.AccelerateInterpolator()).start();
}

function openMenu() {
  if (menuWin || menuClosing || exiting) return;
  ui.run(function () {
    var win = null;
    try {
      if (menuWin || exiting) return;
      var itemDp = 46, gapDp = 8, padDp = 6;
      var menuWdp = padDp * 2 + itemDp * 2 + gapDp;
      var menuHdp = padDp * 2 + itemDp;
      var s = getLandscapeSize();
      var px = w.getX(), py = w.getY(), ph = w.getHeight();
      var below = (py + ph + dp(menuHdp + 4) < s.H);   // 下方放得下就放下方，否则放上方
      var my = below ? py + ph + dp(2) : py - dp(menuHdp) - dp(2);
      var mx = Math.max(0, Math.min(px, s.W - dp(menuWdp)));

      win = floaty.window(
        "<frame w='" + menuWdp + "dp' h='" + menuHdp + "dp'>" +
        "<text id='mTune' text='调' w='" + itemDp + "dp' h='" + itemDp + "dp' gravity='center' textColor='#FFFFFF' textSize='17sp' textStyle='bold'/>" +
        "<text id='mQuit' text='退出' w='" + itemDp + "dp' h='" + itemDp + "dp' gravity='center' textColor='#FFFFFF' textSize='13sp' textStyle='bold'/>" +
        "</frame>");
      win.setPosition(mx, my);
      win.mTune.setBackground(makeShape("#B7A0FF", itemDp / 2, "#8465E6", "#FFFFFF"));
      win.mQuit.setBackground(makeShape("#FF9AA2", itemDp / 2, "#F0506E", "#FFFFFF"));
      win.mTune.click(safe("菜单·调", function () {
        closeMenu();
        openTuneDialog();
      }));
      win.mQuit.click(safe("菜单·退出", function () {
        quitAll();
      }));

      var baseY = dp(padDp);
      var fromDy = below ? -dp(14) : dp(14);
      var baseX1 = dp(padDp);
      var baseX2 = dp(padDp + itemDp + gapDp);
      try {
        popItem(win.mTune, baseX1, baseY, fromDy, 0);
        popItem(win.mQuit, baseX2, baseY, fromDy, 70);
      } catch (e) {
        // 动画失败时直接显示在最终位置
        console.error("菜单动画: " + e);
        win.mTune.setTranslationX(baseX1);
        win.mTune.setTranslationY(baseY);
        win.mQuit.setTranslationX(baseX2);
        win.mQuit.setTranslationY(baseY);
      }
      menuWin = win;
      clearMenuTimer();
      menuAutoTimer = setTimeout(closeMenu, MENU_AUTO_CLOSE_MS);
    } catch (e) {
      console.error("打开菜单失败: " + e);
      try { if (win) win.close(); } catch (e2) {}
      menuWin = null;
    }
  });
}

// 带动画收起，动画结束后关掉菜单窗口
function closeMenu() {
  if (!menuWin || menuClosing) return;
  menuClosing = true;
  clearMenuTimer();
  var win = menuWin;
  ui.run(function () {
    try {
      shrinkItem(win.mQuit, 0);
      shrinkItem(win.mTune, 50);
    } catch (e) {}
  });
  menuCloseTimer = setTimeout(function () {
    menuCloseTimer = null;
    ui.run(function () {
      try { win.close(); } catch (e) {}
    });
    if (menuWin === win) menuWin = null;
    menuClosing = false;
  }, 260);
}

// 立即关闭，不播放动画（退出时用）
function closeMenuNow() {
  clearMenuTimer();
  if (menuWin) {
    try { menuWin.close(); } catch (e) {}
    menuWin = null;
  }
  menuClosing = false;
}

// 彻底退出：关菜单、清理、关悬浮窗、提示、结束脚本
function quitAll() {
  if (stopping || exiting) return;   // 连点/重复调用直接返回
  closeMenuNow();
  cleanup();                         // exiting=true、线程失效、清定时器
  try { w.close(); } catch (e) {}    // 面板消失 = 用户可见的第一证据
  toast("已停止运行脚本");
  setTimeout(function () {
    exit();                          // 收尾；即便这步没跑，上面已事实停止
  }, 250);
}

// ============================================================
// 拖动面板；轻点「≡」调透明度；长按「≡」弹出菜单
// ============================================================
var sx, sy, wx, wy, t0, moved;

w.drag.setOnTouchListener(safe("拖动", function (v, e) {
  var a = e.getAction();
  if (a == ACTION_DOWN) {
    sx = e.getRawX();
    sy = e.getRawY();
    wx = w.getX();
    wy = w.getY();
    t0 = new Date().getTime();
    moved = false;
    menuOpenedByPress = false;
    cancelPressTimer();
    menuPressTimer = setTimeout(function () {
      menuPressTimer = null;
      if (!moved && !exiting) {
        menuOpenedByPress = true;
        if (menuWin) closeMenu(); else openMenu();   // 长按：开 / 关菜单
      }
    }, LONG_PRESS_MS);
  } else if (a == ACTION_MOVE) {
    if (menuOpenedByPress) return true;   // 菜单弹出后，本次按压不再拖动面板
    if (Math.abs(e.getRawX() - sx) > 10 || Math.abs(e.getRawY() - sy) > 10) {
      moved = true;
      cancelPressTimer();
      if (menuWin) closeMenu();           // 开始拖动，收起菜单
    }
    try {
      w.setPosition(wx + (e.getRawX() - sx), wy + (e.getRawY() - sy));
    } catch (err) {}
  } else if (a == ACTION_UP) {
    cancelPressTimer();
    if (menuOpenedByPress) return true;   // 长按弹菜单的这次抬起，不算轻点
    refreshTapPoint();
    var dt = new Date().getTime() - t0;
    if (!moved && dt <= TAP_MS) {
      cycleAlpha();
      if (menuWin) closeMenu();
    }
  } else if (a == ACTION_CANCEL) {
    cancelPressTimer();
  }
  return true;
}));

// ============================================================
// 启动提示与监视器
// ============================================================
if (!auto.service) {
  toast("提示：无障碍服务未开启，点「卡帧」会自动跳转到设置");
}
toast("卡帧面板已显示");
if (DEBUG) {
  console.show();
  console.log("DEBUG 已开启，每 50 次卡帧输出一行统计");
}

// 监视器：每秒检查一次
//  - 一轮卡帧超过 WATCHDOG_MS（例如点击一直不返回）：使旧线程失效并重启
//  - 卡画面的启动点击卡住：复位互斥标志并解除锁定，避免「卡帧」「卡画面」都点不动
function watchdogTick() {
  if (exiting) return;
  var now = java.lang.System.nanoTime();

  if (cycleStart > 0 && now - cycleStart > WATCHDOG_MS * 1e6) {
    console.error("卡帧循环超过 " + WATCHDOG_MS + "ms，正在使旧线程失效并重启");

    // 恢复期间封锁新的卡帧请求
    recovering = true;

    // 先让旧线程全部失效（代际 +1 后，旧线程各循环条件不再成立）
    gen++;
    tapGen++;
    cycleStart = 0;
    busy = false;
    tapJobActive = false;

    // 中断旧线程并清除引用，准备重建
    try { if (worker) worker.interrupt(); } catch (e) {}
    try { if (tapWorker) tapWorker.interrupt(); } catch (e) {}
    worker = null;
    tapWorker = null;

    // 清理旧线程遗留的信号
    drainCycleSignals();

    diagRecord("watchdog-cycle-recovery","generation invalidated gen="+gen+" tapGen="+tapGen);
    // 恢复焦点状态
    focusOff();

    // 重建工作线程；两个新线程均已提交启动后，开放卡帧入口
    if (!exiting) {
      try {
        startTapWorker();
        startWorker();
        recovering = false;
      } catch (e) {
        console.error("线程恢复失败，卡帧入口保持封锁: " + e);
      }
    }
  }
    // 点击任务自身超时恢复：主循环已结束，但点击线程仍卡住
  if (tapJobActive &&
      tapJobStart > 0 &&
      now - tapJobStart > WATCHDOG_MS * 1e6) {

    console.error("点击任务超过 " + WATCHDOG_MS + "ms，正在重启点击线程");

    // 让旧点击线程失效，旧线程返回后不能提交结果
    tapGen++;
    diagRecord("watchdog-tap-recovery","newTapGen="+tapGen+" jobCycle="+tapJobCycleId);

    try {
      if (tapWorker) tapWorker.interrupt();
    } catch (e) {}

    tapWorker = null;

    try { tapSem.drainPermits(); } catch (e) {}
    try { tapDone.drainPermits(); } catch (e) {}

    tapJobActive = false;
    tapJobStart = 0;

    if (!exiting) {
      try {
        startTapWorker();
      } catch (e) {
        console.error("点击线程恢复失败: " + e);
      }
    }
  }

  if (lockTapBusy && lockTapStart > 0 && now - lockTapStart > WATCHDOG_MS * 1e6) {
    console.error("卡画面启动点击超过 " + WATCHDOG_MS + "ms，已复位");
    lockTapGen++;
    lockTapBusy = false;
    lockTapStart = 0;
    if (locked) {
      locked = false;
      lockRunGen++;
      try { if (lockWorker) lockWorker.interrupt(); } catch (e) {}
      lockWorker = null;
      setLockLabel("卡画面");
      focusOff();
    }
  }
}
setInterval(safe("监视器", watchdogTick), 1000);
