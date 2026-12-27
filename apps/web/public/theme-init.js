// Applies the theme saved on this device before the page draws, so it does
// not flash the other theme. "system" (or nothing saved) leaves it to the
// device's own light/dark setting. src/theme.ts writes the choice.
/* global document */
(function () {
  try {
    var t = localStorage.getItem("brokk-theme");
    if (t === "light" || t === "dark") {
      document.documentElement.setAttribute("data-theme", t);
      // The installed app's status bar follows the chosen theme too
      // (src/theme.ts THEME_COLORS).
      var color = t === "dark" ? "#0a0a0a" : "#ffffff";
      var metas = document.querySelectorAll('meta[name="theme-color"]');
      for (var i = 0; i < metas.length; i++) metas[i].content = color;
    }
  } catch {
    // No storage (a private window): the device's setting applies.
  }
})();
