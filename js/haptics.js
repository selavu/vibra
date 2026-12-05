// Haptic feedback.
// Android: Vibration API.
// iPhone: Safari has no vibrate(); the system haptic plays when a native <input type="checkbox" switch>
// is toggled. iOS 17.4–26.4 also allowed a programmatic label.click() (iosTick below); iOS 26.5+ only
// reacts to a real finger tap on the switch. So on iPhone every button gets an invisible native switch
// covering it: the finger really taps the switch (→ haptic), and the click is passed on to the button.
let enabled = true;
export function setHaptics(v) { enabled = v; document.documentElement.classList.toggle('nohap', !v); }
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

let lastOverlayTap = 0;

function iosTick() {
  const label = document.createElement('label');
  label.setAttribute('aria-hidden', 'true');
  label.style.display = 'none';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('switch', '');
  label.appendChild(input);
  document.head.appendChild(label);
  label.click();
  document.head.removeChild(label);
}

export function tap(strength = 'light') {
  if (!enabled) return;
  try {
    if (isIOS) {
      if (Date.now() - lastOverlayTap < 400) return; // the finger already got the tick from the overlay
      iosTick();
      if (strength === 'heavy') setTimeout(iosTick, 90);
      return;
    }
    if (navigator.vibrate) navigator.vibrate(strength === 'heavy' ? 25 : strength === 'medium' ? 15 : 8);
  } catch {}
}

// ---------- iOS 26.5+: invisible native switches over buttons ----------
let touch = null;
function onTouchStart(e) {
  const t = e.touches[0];
  touch = { x: t.clientX, y: t.clientY, moved: false, scrollers: scrollPositions(e.target) };
}
function onTouchMove(e) {
  if (!touch) return;
  const t = e.touches[0];
  if (Math.abs(t.clientX - touch.x) > 10 || Math.abs(t.clientY - touch.y) > 10) touch.moved = true;
}
function scrollPositions(el) {
  const out = [];
  for (let n = el; n && n !== document; n = n.parentNode) if (n.scrollHeight > n.clientHeight) out.push([n, n.scrollTop]);
  return out;
}
const scrolled = () => touch && (touch.moved || touch.scrollers.some(([n, top]) => Math.abs(n.scrollTop - top) > 4));

// The tap on the switch bubbles to its button as a normal click (the button's handlers run as usual).
// Only a scroll that started on a switch and ended in a click (iOS 26) is swallowed, before any handler.
function guardScroll(e) {
  if (!e.target.matches?.('input[data-hap]')) return;
  if (scrolled()) { e.preventDefault(); e.stopImmediatePropagation(); return; }
  lastOverlayTap = Date.now();
  if (e.target.parentElement?.disabled) { e.preventDefault(); e.stopImmediatePropagation(); }
}

const SKIP = '[data-nohap], label';
function attach(btn) {
  if (btn.querySelector(':scope > input[data-hap]') || btn.closest(SKIP) || btn.querySelector('button, a, input, select')) return;
  const sw = document.createElement('input');
  sw.type = 'checkbox';
  sw.setAttribute('switch', '');
  sw.setAttribute('data-hap', '');
  sw.setAttribute('aria-hidden', 'true');
  sw.tabIndex = -1;
  if (getComputedStyle(btn).position === 'static') btn.style.position = 'relative';
  btn.appendChild(sw);
}
function scan(root) {
  if (root.nodeType !== 1) return;
  if (root.matches('button')) attach(root);
  root.querySelectorAll('button').forEach(attach);
}
export function initHaptics() {
  if (!isIOS) return;
  document.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
  document.addEventListener('touchmove', onTouchMove, { passive: true, capture: true });
  window.addEventListener('click', guardScroll, true);
  const css = document.createElement('style');
  css.textContent = `input[data-hap]{position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;border:0;opacity:0;z-index:5;cursor:inherit;-webkit-appearance:auto;appearance:auto;-webkit-tap-highlight-color:transparent}
    .nohap input[data-hap]{display:none}`;
  document.head.appendChild(css);
  scan(document.body);
  new MutationObserver(list => { for (const m of list) m.addedNodes.forEach(scan); })
    .observe(document.body, { childList: true, subtree: true });
}
