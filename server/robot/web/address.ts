import { isIP } from "node:net";
import { isSocialNetworkUrl } from "../../../shared/prospection/csv";

/**
 * Les adresses que le lecteur de pages refuse (ENF-05, EX-M7-03, CONF-09) :
 *  - toute adresse IP qui n'est pas publique : boucle locale, réseaux privés,
 *    partagés (CGNAT), lien local (dont 169.254.169.254, les métadonnées des
 *    nuages), documentation, multidiffusion, réservés ; en IPv6, tout ce qui
 *    n'est pas unicast global (2000::/3), et dans celui-ci la documentation,
 *    Teredo, ORCHID, les adresses locales ; une IPv4 enveloppée dans une IPv6
 *    (mappée ::ffff:a.b.c.d, NAT64 64:ff9b::/96, 6to4 2002::/16) est jugée
 *    comme l'IPv4 qu'elle porte ;
 *  - tout nom qui ne désigne pas un site public : un seul libellé, localhost,
 *    .local, .internal, .home.arpa, .onion et les autres noms réservés ;
 *  - un hôte écrit en adresse IP, sous toutes ses formes numériques (le site
 *    d'un établissement a un nom ; robots.txt vaut pour un nom) ;
 *  - LinkedIn et tout réseau social ou site de profils : jamais lus.
 * Chaque refus est un code, jamais la valeur.
 */

/** [premier octet, masque] des plages IPv4 refusées, en entiers non signés. */
const REFUSED_IPV4: ReadonlyArray<readonly [string, number, string]> = [
  ["0.0.0.0", 8, "this_network"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "shared"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link_local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "protocol_assignments"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "relay_anycast"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
];

function ipv4ToNumber(address: string): number {
  return address
    .split(".")
    .reduce((value, part) => value * 256 + Number(part), 0);
}

const IPV4_RANGES = REFUSED_IPV4.map(([first, bits, reason]) => ({
  base: ipv4ToNumber(first),
  size: 2 ** (32 - bits),
  reason,
}));

/** Le refus d'une IPv4 en notation pointée, ou null quand elle est publique. */
function ipv4Refusal(address: string): string | null {
  const value = ipv4ToNumber(address);
  for (const range of IPV4_RANGES)
    if (value >= range.base && value < range.base + range.size)
      return `ipv4_${range.reason}`;
  return null;
}

/** Les huit groupes de 16 bits d'une IPv6 (sans zone), ou null. */
export function parseIpv6(text: string): number[] | null {
  if (isIP(text) !== 6 || text.includes("%")) return null;
  let value = text.toLowerCase();
  // Une fin pointée (::ffff:10.0.0.1) devient deux groupes.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (dotted) {
    const parts = dotted[1]!.split(".").map(Number);
    value =
      value.slice(0, -dotted[1]!.length) +
      `${((parts[0]! << 8) | parts[1]!).toString(16)}:${((parts[2]! << 8) | parts[3]!).toString(16)}`;
  }
  const [head, tail] = value.includes("::")
    ? (value.split("::") as [string, string])
    : [value, null];
  const headGroups = head === "" ? [] : head.split(":");
  const tailGroups = tail === null || tail === "" ? [] : tail.split(":");
  const missing = 8 - headGroups.length - tailGroups.length;
  if (tail === null ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...headGroups,
    ...Array<string>(tail === null ? 0 : missing).fill("0"),
    ...tailGroups,
  ].map(group => Number.parseInt(group, 16));
  return groups.length === 8 &&
    groups.every(group => Number.isInteger(group) && group >= 0)
    ? groups
    : null;
}

const embeddedIpv4 = (high: number, low: number) =>
  [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");

/** Le refus d'une IPv6, ou null quand elle est publique (une IPv4 enveloppée est jugée comme telle). */
function ipv6Refusal(groups: number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zeroPrefix = (count: number) =>
    groups.slice(0, count).every(group => group === 0);
  if (zeroPrefix(8)) return "ipv6_unspecified";
  if (zeroPrefix(7) && g7 === 1) return "ipv6_loopback";
  // ::ffff:a.b.c.d (mappée) et ::ffff:0:a.b.c.d (traduite) : l'IPv4 portée.
  if (
    (zeroPrefix(5) && g5 === 0xffff) ||
    (zeroPrefix(4) && g4 === 0xffff && g5 === 0)
  ) {
    const refusal = ipv4Refusal(embeddedIpv4(g6, g7));
    return refusal && `mapped_${refusal}`;
  }
  // NAT64 bien connu 64:ff9b::/96 : l'IPv4 portée ; 64:ff9b:1::/48 (usage local) refusé.
  if (
    g0 === 0x64 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    const refusal = ipv4Refusal(embeddedIpv4(g6, g7));
    return refusal && `nat64_${refusal}`;
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return "ipv6_nat64_local";
  // ::a.b.c.d (compatible IPv4, abandonnée) et le reste de ::/8.
  if ((g0 & 0xff00) === 0) return "ipv6_reserved";
  // 6to4 2002::/16 : l'IPv4 des bits 16 à 48.
  if (g0 === 0x2002) {
    const refusal = ipv4Refusal(embeddedIpv4(g1, g2));
    return refusal && `6to4_${refusal}`;
  }
  if ((g0 & 0xe000) !== 0x2000) {
    if ((g0 & 0xfe00) === 0xfc00) return "ipv6_unique_local";
    if ((g0 & 0xffc0) === 0xfe80) return "ipv6_link_local";
    if ((g0 & 0xffc0) === 0xfec0) return "ipv6_site_local";
    if ((g0 & 0xff00) === 0xff00) return "ipv6_multicast";
    return "ipv6_not_global";
  }
  // Dans 2000::/3 : Teredo, ORCHID et protocoles (2001::/23), documentation (2001:db8::/32, 3fff::/20).
  if (g0 === 0x2001 && g1 < 0x200) return "ipv6_protocol_assignments";
  if (g0 === 0x2001 && g1 === 0xdb8) return "ipv6_documentation";
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return "ipv6_documentation";
  return null;
}

/**
 * Le refus d'une adresse IP telle que la rend une résolution (« 10.0.0.1 »,
 * « ::ffff:10.0.0.1 »…), ou null quand elle est publique. Ce qui n'est pas
 * une adresse IP lisible est refusé.
 */
export function addressRefusal(address: string): string | null {
  const text = address.replace(/^\[(.*)\]$/, "$1");
  const family = isIP(text);
  if (family === 4) return ipv4Refusal(text);
  if (family === 6) {
    const groups = parseIpv6(text);
    return groups ? ipv6Refusal(groups) : "ipv6_unreadable";
  }
  return "not_an_address";
}

/** Une partie d'IPv4 écrite en décimal, octal (0…) ou hexadécimal (0x…), comme la lit un navigateur. */
function ipv4Part(part: string): number | null {
  if (/^0x[0-9a-f]*$/i.test(part))
    return part.length === 2 ? 0 : Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part.slice(1), 8);
  if (/^(?:0|[1-9]\d*)$/.test(part)) return Number(part);
  return null;
}

/**
 * L'IPv4 pointée que désigne un hôte écrit sous une forme numérique, comme
 * la lit l'analyseur d'URL des navigateurs (WHATWG) : « 127.1 »,
 * « 0x7f.0.0.1 », « 0177.0.0.1 », « 2130706433 », « 0x7f000001 »… ; null
 * quand l'hôte n'en est pas une, "invalid" quand il en a l'air sans en être
 * une valide (refusé lui aussi).
 */
export function ipv4FromHost(host: string): string | "invalid" | null {
  const labels = host.toLowerCase().split(".");
  if (labels.length > 1 && labels[labels.length - 1] === "") labels.pop();
  const last = labels[labels.length - 1] ?? "";
  // Le dernier libellé numérique fait de l'hôte une IPv4 (règle « ends in a number »).
  if (!/^(?:\d+|0x[0-9a-f]*)$/.test(last)) return null;
  if (labels.length > 4) return "invalid";
  const parts = labels.map(ipv4Part);
  if (parts.some(part => part === null)) return "invalid";
  const numbers = parts as number[];
  const head = numbers.slice(0, -1);
  if (head.some(part => part > 255)) return "invalid";
  const tail = numbers[numbers.length - 1]!;
  if (tail >= 256 ** (5 - numbers.length)) return "invalid";
  let value = tail;
  head.forEach((part, index) => {
    value += part * 256 ** (3 - index);
  });
  return [
    value >>> 24,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]
    .map(String)
    .join(".");
}

/** Domaines de premier niveau réservés ou internes : jamais un site public. */
const RESERVED_TOP_LEVEL = new Set([
  "local",
  "localhost",
  "internal",
  "onion",
  "test",
  "example",
  "invalid",
  "intranet",
  "lan",
  "corp",
  "home",
  "private",
  "localdomain",
  "arpa",
  "alt",
]);

/**
 * Réseaux sociaux et sites de profils (EX-M7-03, CONF-09) : ceux que refuse
 * l'import (shared/prospection/csv.ts), et les autres réseaux, leurs domaines
 * de liens et de médias.
 */
const SOCIAL_NETWORK_DOMAINS = [
  "linkedin.com",
  "linkedin.cn",
  "lnkd.in",
  "licdn.com",
  "viadeo.com",
  "xing.com",
  "facebook.com",
  "fb.com",
  "fb.me",
  "fbcdn.net",
  "messenger.com",
  "instagram.com",
  "threads.net",
  "whatsapp.com",
  "twitter.com",
  "x.com",
  "t.co",
  "tiktok.com",
  "snapchat.com",
  "pinterest.com",
  "reddit.com",
  "tumblr.com",
  "youtube.com",
  "youtu.be",
  "telegram.org",
  "t.me",
  "vk.com",
  "bsky.app",
  "mastodon.social",
  "doctoralia.fr",
];

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Si un hôte est un réseau social ou un site de profils (sous-domaines compris). */
export function isSocialNetworkHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    SOCIAL_NETWORK_DOMAINS.some(
      domain => name === domain || name.endsWith(`.${domain}`)
    ) || isSocialNetworkUrl(`https://${name}/`)
  );
}

/**
 * Le refus d'un hôte d'URL (déjà en minuscules et en punycode, comme le rend
 * `new URL()`, ou écrit à la main), ou null quand le lecteur peut le
 * résoudre. Une adresse IP, sous quelque forme que ce soit, est refusée.
 */
export function hostRefusal(rawHost: string): string | null {
  const host = rawHost.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "") return "host_empty";
  if (isIP(host) !== 0 || host.includes(":")) return "ip_literal";
  const ipv4 = ipv4FromHost(host);
  if (ipv4 !== null) return "ip_literal";
  const name = host.replace(/\.$/, "");
  if (!name.includes(".")) return "single_label";
  if (!HOSTNAME.test(name) || name.length > 253) return "host_invalid";
  const labels = name.split(".");
  const top = labels[labels.length - 1]!;
  if (RESERVED_TOP_LEVEL.has(top)) return `reserved_name:${top}`;
  if (name.endsWith(".home.arpa")) return "reserved_name:home.arpa";
  if (isSocialNetworkHost(name)) return "social_network";
  return null;
}

/** Deux hôtes du même site : égaux, au « www. » de tête près. */
export function sameSite(left: string, right: string): boolean {
  const bare = (host: string) =>
    host
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^www\./, "");
  return bare(left) === bare(right);
}
