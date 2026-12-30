// Whom a limit counts. One connection usually has a whole /64 network of IPv6
// addresses, so its first half stands for all of them. Some providers and hosts
// hand out a /48, which is 65,536 of those. So that one counts as well, with a
// higher limit.
export function network(address: string | null, groupsKept: 3 | 4 = 4) {
  const ip = (address ?? 'unknown').toLowerCase();
  // An IPv4 address in the form of IPv6 is still an IPv4 address.
  const four = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (four || !ip.includes(':')) return four?.[1] ?? ip;
  const [head, tail] = ip.split('::');
  const groups = head ? head.split(':') : [];
  const rest = tail ? tail.split(':') : [];
  // `::` stands for as many zeros as are missing.
  if (tail !== undefined) while (groups.length + rest.length < 8) groups.push('0');
  return `${[...groups, ...rest].slice(0, groupsKept).map(x => x.replace(/^0+(?=.)/, '')).join(':')}::/${groupsKept * 16}`;
}
