import { describe, expect, test } from "bun:test"
import { browserAddressValue, browserTabLabel } from "../src/browser-ui.js"
import { DEFAULT_BROWSER_URL } from "../src/constants.js"

describe("browser UI display policy", () => {
  test("renders the internal bootstrap page as a friendly empty tab", () => {
    expect(browserAddressValue(DEFAULT_BROWSER_URL)).toBe("")
    expect(browserTabLabel("OpenCode Browser", DEFAULT_BROWSER_URL)).toBe("New tab")
  })

  test("keeps real page addresses and titles", () => {
    expect(browserAddressValue("https://example.com/work")).toBe("https://example.com/work")
    expect(browserTabLabel(" Example\u0000 title ", "https://example.com/work")).toBe("Example  title")
    expect(browserTabLabel("", "https://example.com/work")).toBe("example.com")
  })
})
