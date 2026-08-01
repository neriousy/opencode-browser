import { DEFAULT_BROWSER_URL } from "./constants.js"

export const BROWSER_IDLE_FOOTER = " ctrl+l location · ctrl+shift+b back "

export function browserAddressValue(url: string): string {
  return url === DEFAULT_BROWSER_URL ? "" : url
}

export function browserTabLabel(title: string, url: string): string {
  if (url === DEFAULT_BROWSER_URL) return "New tab"
  const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()
  if (cleanTitle) return cleanTitle
  try {
    const parsed = new URL(url)
    return parsed.hostname || "New tab"
  } catch {
    return "New tab"
  }
}
