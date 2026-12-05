// Haptic feedback. Android: Vibration API. iPhone (iOS 18+): Safari has no vibrate(),
// but toggling a native <input switch> produces the system haptic tick.
let enabled = true;
let label = null;
export function setHaptics(v) { enabled = v; }
function ensure() {
  if (label) return label;
  label = document.createElement('label');
  label.style.cssText = 'position:fixed;left:-100px;top:-100px;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
  label.setAttribute('aria-hidden', 'true');
  const inp = document.createElement('input');
  inp.type = 'checkbox';
  inp.setAttribute('switch', '');
  inp.tabIndex = -1;
  label.appendChild(inp);
  document.body.appendChild(label);
  return label;
}
export function tap(strength = 'light') {
  if (!enabled) return;
  if (navigator.vibrate) { navigator.vibrate(strength === 'heavy' ? 25 : strength === 'medium' ? 15 : 8); return; }
  try { ensure().click(); } catch {}
}
