// A worker whose program (sw.js's PROGRAM_VERSION) is older than the manifest that Chrome read
// runs a cached module graph. It reloads the extension, once per manifest version: the mark
// self_reload holds the version of the last reload, so a reload that did not help is no loop.
// The check reads sw.js's literal only: it relies on Chrome taking sw.js and its imports as one program (a new sw.js brings its new imports).
const MARK = "self_reload";

export async function reloadIfStale(chrome, programVersion) {
  const manifestVersion = chrome.runtime.getManifest().version;
  if (programVersion === manifestVersion) return false;
  try {
    const got = await chrome.storage.local.get(MARK);
    if (got[MARK] === manifestVersion) {
      console.warn(`receiver: the program is ${programVersion}, the manifest is ${manifestVersion}, and a reload for ${manifestVersion} did not help`);
      return false;
    }
    await chrome.storage.local.set({ [MARK]: manifestVersion });
    chrome.runtime.reload();
    return true;
  } catch {
    return false;
  }
}
