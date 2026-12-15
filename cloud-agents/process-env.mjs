// The Windows credential helper needs native process discovery and the user profile.
// Keep the allowlist identical across both process boundaries.
const system = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|TEMP|TMP|LANG|XDG_CONFIG_HOME|ComSpec|PATHEXT|windir|HOMEDRIVE|HOMEPATH|USERNAME|USERDOMAIN|ProgramFiles|ProgramData)$/i;

export function runnerEnvironment(source, prefix, includeAdapter = false) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    system.test(key) || key === prefix + "_TOKEN" || (includeAdapter && key === prefix + "_EXECUTOR")));
}
