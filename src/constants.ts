export const BROWSER_ROUTE = "browser"
export const BROWSER_MODE = "opencode-browser"
export const CONTROL_MCP_NAME = "opencode-browser-control"
export const DEVTOOLS_MCP_NAME = "opencode-browser-devtools"
export const BROWSER_MCP_NAMES = [CONTROL_MCP_NAME, DEVTOOLS_MCP_NAME] as const
export const MCP_DISCONNECT_TIMEOUT_MS = 1_000
export const DEFAULT_BROWSER_URL =
  "data:text/html;charset=utf-8,%3Ctitle%3EOpenCode%20Browser%3C%2Ftitle%3E%3Cstyle%3Ehtml%7Bcolor-scheme%3Adark%3Bfont-family%3Asystem-ui%7Dbody%7Bdisplay%3Agrid%3Bmin-height%3A100vh%3Bmargin%3A0%3Bplace-items%3Acenter%3Bbackground%3A%230d1117%3Bcolor%3A%23c9d1d9%7Dmain%7Btext-align%3Acenter%7Dh1%7Bcolor%3A%2358a6ff%7D%3C%2Fstyle%3E%3Cmain%3E%3Ch1%3EOpenCode%20Browser%3C%2Fh1%3E%3Cp%3EUse%20the%20browser%20tools%20or%20%2Fbrowser%20to%20open%20this%20view.%3C%2Fp%3E%3C%2Fmain%3E#opencode-browser"

export const CONTROL_ENDPOINT_ENV = "OPENCODE_BROWSER_CONTROL_ENDPOINT"
export const CONTROL_TOKEN_ENV = "OPENCODE_BROWSER_CONTROL_TOKEN"
export const CONTROL_MCP_MODE_ENV = "OPENCODE_BROWSER_CONTROL_MODE"
export const CONTROLLER_MCP_MODE_SINGLE_PAGE = "single-page"
export const CONTROLLER_MCP_MODE_MULTI_TAB = "multi-tab"
export type ControllerMcpMode = typeof CONTROLLER_MCP_MODE_SINGLE_PAGE | typeof CONTROLLER_MCP_MODE_MULTI_TAB
