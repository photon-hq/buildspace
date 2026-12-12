// A verbatim copy of evaluateCompatibility from application-manifest
// scripts/payload-gate/model.mjs as of 2026-12-11, so the tests match
// the check's patterns against the messages the gate really writes.
// `baseline` holds each application's image on main in the same environment.
// A reader keeps every marker that image reads: stored payloads may still carry
// markers no running writer emits any more. An application without a baseline
// is new to the environment.
export function evaluateCompatibility(proposed, running, baseline = []) {
  const applies = (reader, marker) => (!reader.readNamespaces || reader.readNamespaces.includes(marker.split('.')[0]))
    && (!reader.readKinds || reader.readKinds.includes(marker.split('.')[1]));
  const intersects = (reader, writer) => {
    const namespaces = writer.writeNamespaces ?? writer.writes?.map((marker) => marker.split('.')[0]);
    return !reader.readNamespaces || !namespaces?.length || namespaces.some((namespace) => reader.readNamespaces.includes(namespace));
  };
  const failures = [];
  for (const candidate of proposed) {
    for (const error of candidate.errors ?? []) failures.push(`${candidate.id}: ${error}`);
    for (const peer of running) {
      if ((candidate.writes && peer.reads && intersects(peer, candidate)) || (candidate.reads && peer.writes && intersects(candidate, peer))) {
        for (const error of peer.errors ?? []) failures.push(`${peer.id}: ${error}`);
      }
      if (candidate.writes && peer.reads) {
        // The image a candidate replaces can never learn a marker the candidate
        // introduces, so it only lags while the candidate rolls out.
        const replaced = peer.id === candidate.id && peer.image !== candidate.image;
        for (const marker of candidate.writes) if (applies(peer, marker) && !peer.reads.includes(marker) && !(replaced && candidate.reads?.includes(marker))) failures.push(`${candidate.id} emits ${marker}; running reader ${peer.id} (${peer.image}) does not support it`);
      }
      if (candidate.reads && peer.writes) {
        for (const marker of peer.writes) if (applies(candidate, marker) && !candidate.reads.includes(marker)) failures.push(`${candidate.id} does not support ${marker} from running writer ${peer.id} (${peer.image})`);
      }
    }
    for (const marker of candidate.writes ?? []) if (!running.some((peer) => peer.reads && applies(peer, marker))) failures.push(`${candidate.id}: no proven deployed reader for ${marker}`);
    const previous = baseline.find((item) => item.id === candidate.id && item.reads);
    if (candidate.reads && previous && !candidate.errors?.length) {
      if (previous.errors?.length) failures.push(...previous.errors.map((error) => `${candidate.id}: read support of its image on main is unknown: ${error}`));
      else for (const marker of previous.reads) if (!candidate.reads.includes(marker)) failures.push(`${candidate.id} drops ${marker}, which its image on main (${previous.image}) reads; stored payloads may still carry it`);
    }
  }
  return { blocked: failures.length > 0, failures: [...new Set(failures)].sort() };
}
