// boot.js: a safety net for start-up. It is a plain script (not a module) and loads before the app,
// so it runs even if the app itself gets stuck (for example the phone's database not answering).
// If Liftly hasn't drawn its first screen within a few seconds, it offers "Tap to reload"
// instead of leaving an empty screen, and remembers what went wrong (shown in Settings).
(function () {
  var WAIT_MS = 8000;
  window.liftlyBoot = { stage: 'loading the app', started: false };
  setTimeout(function () {
    var boot = window.liftlyBoot;
    if (boot.started) return;
    try {
      localStorage.setItem('liftly-startup-problem', JSON.stringify({ at: Date.now(), stage: boot.stage }));
    } catch (e) { /* storage unavailable: nothing to remember */ }
    var main = document.getElementById('main');
    if (!main) return;
    main.innerHTML = '<div class="notice danger"><strong>Liftly is taking too long to start.</strong>'
      + '<br>Your data is safe. Tap below to try again.</div>'
      + '<button type="button" class="btn primary block" id="boot-reload">Reload</button>';
    document.getElementById('boot-reload').addEventListener('click', function () { location.reload(); });
  }, WAIT_MS);
})();
