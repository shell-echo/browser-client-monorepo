// browser-client theme bootstrap. Source for the generated public/theme-init.js.
// This classic external script also runs under the extension's strict MV3 CSP.
;(() => {
  let theme = "system"
  const root = document.documentElement
  const namespace = root.dataset?.appNamespace?.trim()
  const key = namespace ? `browser-client-theme:${namespace}` : "browser-client-theme"
  const isValid = (value) => value === "light" || value === "dark" || value === "system"
  try {
    let saved = window.localStorage.getItem(key)
    if (!isValid(saved) && namespace && root.dataset.appLegacy === "true") {
      const legacy = window.localStorage.getItem("browser-client-theme")
      if (isValid(legacy)) {
        try {
          window.localStorage.setItem(key, legacy)
          saved = legacy
          try {
            window.localStorage.removeItem("browser-client-theme")
          } catch {
            /* Keep the migrated namespaced preference even if legacy cleanup fails. */
          }
        } catch {
          if (saved !== null) {
            try {
              window.localStorage.removeItem(key)
            } catch {
              /* Retain the existing preference when storage is read-only or full. */
            }
          }
          saved = legacy
        }
      }
    }
    if (saved !== null && !isValid(saved)) {
      try {
        window.localStorage.removeItem(key)
      } catch {
        /* Read-only or minimal storage mocks must not prevent theme paint. */
      }
    }
    if (saved === "light" || saved === "dark") theme = saved
  } catch {
    // A blocked localStorage must not prevent the page from rendering.
  }
  const dark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
  root.classList.remove("light", "dark")
  root.classList.add(theme === "system" ? (dark ? "dark" : "light") : theme)
})()
