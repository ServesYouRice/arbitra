import { win32 } from "node:path";

/** Never search the audited directory or PATH for a Windows system helper. */
export function windowsProgram(name: "powershell.exe" | "taskkill.exe" | "reg.exe" | "tasklist.exe"): string {
  const root = process.env["SystemRoot"] ?? "";
  // A rooted path without a drive still depends on the current drive.
  const system = win32.isAbsolute(root) && /^[a-z]:[\\/]/iu.test(root) ? root : "C:\\Windows";
  return win32.join(system, "System32", name === "powershell.exe" ? "WindowsPowerShell\\v1.0" : "", name);
}
