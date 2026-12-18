// Whether `remote` (x.y.z) is a newer release than `local`. Anything else, such as a pre-release tag, counts as not newer.
export function isNewerVersion(remote, local) {
    const parse = v => /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim())?.slice(1).map(Number);
    const r = parse(remote);
    const l = parse(local);
    if (!r || !l) return false;
    for (let i = 0; i < 3; i++) if (r[i] !== l[i]) return r[i] > l[i];
    return false;
}
