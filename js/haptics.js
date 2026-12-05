// Haptic feedback.
// Android: Vibration API. iPhone (iOS 18+): Safari has no vibrate(), but clicking the <label>
// of a native <input type="checkbox" switch> plays the system haptic. The element must be a
// fresh one created inside the tap (user gesture), so we create → click → remove each time.
let enabled = true;
export function setHaptics(v) { enabled = v; }
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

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
      iosTick();
      if (strength === 'heavy') setTimeout(iosTick, 90);
      return;
    }
    if (navigator.vibrate) navigator.vibrate(strength === 'heavy' ? 25 : strength === 'medium' ? 15 : 8);
  } catch {}
}
