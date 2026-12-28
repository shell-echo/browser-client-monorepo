export const THEME_STORAGE_KEY = "browser-client-theme"
export const DARK_MODE_QUERY = "(prefers-color-scheme: dark)"
export type Theme = "light" | "dark" | "system"

let warnedMissingThemeNamespace = false

function warnMissingThemeNamespaceOnce() {
  if (warnedMissingThemeNamespace) return
  if (typeof document === "undefined" || !document.documentElement) return
  if (typeof location === "undefined") return
  if (location.hostname !== "127.0.0.1" && location.hostname !== "localhost") return
  warnedMissingThemeNamespace = true
  console.warn(
    "[@browser-client/ui] Missing data-app-namespace on <html>; falling back to the global theme storage key. Set data-app-namespace in the app shell to isolate multi-instance preferences.",
  )
}

export function themeStorageKey(namespace?: string) {
  const explicit = namespace?.trim()
  if (namespace !== undefined) return explicit ? `${THEME_STORAGE_KEY}:${explicit}` : THEME_STORAGE_KEY
  const fromDom = typeof document === "undefined" ? undefined : document.documentElement?.dataset?.appNamespace?.trim()
  if (fromDom) return `${THEME_STORAGE_KEY}:${fromDom}`
  warnMissingThemeNamespaceOnce()
  return THEME_STORAGE_KEY
}

// Normalize the namespaced preference before hydration and the first paint.
// Keep this self-contained so it works before the application JS loads.
// Removing an invalid preference uses the system default without allocating
// storage, so recovery also works when setItem would exceed the quota.
export const THEME_STORAGE_SCRIPT =
  "(()=>{try{const key=" +
  JSON.stringify(THEME_STORAGE_KEY) +
  ';const valid=v=>v==="light"||v==="dark"||v==="system";const root=typeof document==="undefined"?null:document.documentElement;const namespace=root?.dataset?.appNamespace?.trim();const target=namespace?key+":"+namespace:key;let saved=window.localStorage.getItem(target);if(!valid(saved)&&namespace&&root.dataset.appLegacy==="true"){const legacy=window.localStorage.getItem(key);if(valid(legacy)){try{window.localStorage.setItem(target,legacy);saved=legacy;try{window.localStorage.removeItem(key)}catch{}}catch{}}}if(saved!==null&&!valid(saved))window.localStorage.removeItem(target)}catch{}})()'

export function normalizeTheme(value: unknown): Theme {
  return value === "light" || value === "dark" ? value : "system"
}

export const THEME_APPLY_SCRIPT =
  '(()=>{const root=document.documentElement;let theme="system";try{const key="browser-client-theme";const valid=v=>v==="light"||v==="dark"||v==="system";const namespace=root.dataset?.appNamespace?.trim();let saved=localStorage.getItem(namespace?key+":"+namespace:key);if(!valid(saved)&&namespace&&root.dataset.appLegacy==="true")saved=localStorage.getItem(key);if(saved==="light"||saved==="dark")theme=saved}catch{}const dark=typeof matchMedia==="function"&&matchMedia("(prefers-color-scheme: dark)").matches;root.classList.remove("light","dark");root.classList.add(theme==="system"?(dark?"dark":"light"):theme)})()'

export function readTheme(): Theme {
  try {
    const key = themeStorageKey()
    const saved = window.localStorage.getItem(key)
    if (saved === "light" || saved === "dark" || saved === "system") return saved
    const legacy = key !== THEME_STORAGE_KEY && document.documentElement?.dataset?.appLegacy === "true"
    return normalizeTheme(legacy ? window.localStorage.getItem(THEME_STORAGE_KEY) : saved)
  } catch {
    return "system"
  }
}

export function applyTheme(theme: Theme, systemDark: boolean) {
  const root = document.documentElement
  root.classList.remove("light", "dark")
  root.classList.add(theme === "system" ? (systemDark ? "dark" : "light") : theme)
}
