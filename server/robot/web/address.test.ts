import { describe, expect, it } from "vitest";
import { useNoNetwork } from "../testing/noNetwork";
import {
  addressRefusal,
  hostRefusal,
  ipv4FromHost,
  isSocialNetworkHost,
  sameSite,
} from "./address";

const network = useNoNetwork();

/**
 * Les adresses que le lecteur refuse (ENF-05, EX-M7-03) : chaque plage IPv4
 * et IPv6 non publique, une IPv4 enveloppée (mappée, NAT64, 6to4) jugée
 * comme l'IPv4 portée, les formes numériques d'une IPv4 qu'accepte un
 * navigateur, les noms internes ou réservés, LinkedIn et les réseaux sociaux.
 */

describe("addressRefusal (adresses rendues par la résolution)", () => {
  it.each([
    ["0.0.0.0", "ipv4_this_network"],
    ["0.1.2.3", "ipv4_this_network"],
    ["10.0.0.1", "ipv4_private"],
    ["10.255.255.255", "ipv4_private"],
    ["100.64.0.1", "ipv4_shared"],
    ["100.127.255.254", "ipv4_shared"],
    ["127.0.0.1", "ipv4_loopback"],
    ["127.255.0.9", "ipv4_loopback"],
    ["169.254.169.254", "ipv4_link_local"],
    ["172.16.0.1", "ipv4_private"],
    ["172.31.255.255", "ipv4_private"],
    ["192.0.0.8", "ipv4_protocol_assignments"],
    ["192.0.2.10", "ipv4_documentation"],
    ["192.88.99.1", "ipv4_relay_anycast"],
    ["192.168.1.1", "ipv4_private"],
    ["198.18.0.1", "ipv4_benchmarking"],
    ["198.19.255.1", "ipv4_benchmarking"],
    ["198.51.100.7", "ipv4_documentation"],
    ["203.0.113.5", "ipv4_documentation"],
    ["224.0.0.251", "ipv4_multicast"],
    ["239.255.255.250", "ipv4_multicast"],
    ["240.0.0.1", "ipv4_reserved"],
    ["255.255.255.255", "ipv4_reserved"],
  ])("refuse l'IPv4 %s (%s)", (address, code) => {
    expect(addressRefusal(address)).toBe(code);
  });

  it.each([
    "93.184.216.34",
    "51.15.0.10",
    "8.8.8.8",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.169.0.1",
    "198.20.0.1",
    "223.255.255.254",
  ])("laisse l'IPv4 publique %s", address => {
    expect(addressRefusal(address)).toBeNull();
  });

  it.each([
    ["::", "ipv6_unspecified"],
    ["::1", "ipv6_loopback"],
    ["::a00:1", "ipv6_reserved"],
    ["100::1", "ipv6_not_global"],
    ["64:ff9b:1::a00:1", "ipv6_nat64_local"],
    ["fc00::1", "ipv6_unique_local"],
    ["fd12:3456::1", "ipv6_unique_local"],
    ["fe80::1", "ipv6_link_local"],
    ["febf::1", "ipv6_link_local"],
    ["fec0::1", "ipv6_site_local"],
    ["ff02::1", "ipv6_multicast"],
    ["4000::1", "ipv6_not_global"],
    ["2001::1", "ipv6_protocol_assignments"],
    ["2001:1ff::1", "ipv6_protocol_assignments"],
    ["2001:db8::1", "ipv6_documentation"],
    ["3fff::1", "ipv6_documentation"],
    ["5f00::1", "ipv6_not_global"],
  ])("refuse l'IPv6 %s (%s)", (address, code) => {
    expect(addressRefusal(address)).toBe(code);
  });

  it.each([
    ["::ffff:10.0.0.1", "mapped_ipv4_private"],
    ["::ffff:127.0.0.1", "mapped_ipv4_loopback"],
    ["::ffff:a9fe:a9fe", "mapped_ipv4_link_local"],
    ["[::ffff:10.0.0.1]", "mapped_ipv4_private"],
    ["::ffff:0:192.168.0.1", "mapped_ipv4_private"],
    ["64:ff9b::7f00:1", "nat64_ipv4_loopback"],
    ["64:ff9b::169.254.169.254", "nat64_ipv4_link_local"],
    ["2002:a00:1::1", "6to4_ipv4_private"],
    ["2002:7f00:1::", "6to4_ipv4_loopback"],
    ["2002:c0a8:101::1", "6to4_ipv4_private"],
  ])("juge l'IPv4 enveloppée dans %s (%s)", (address, code) => {
    expect(addressRefusal(address)).toBe(code);
  });

  it.each([
    "::ffff:93.184.216.34",
    "64:ff9b::5db8:d822",
    "2002:5db8:d822::1",
    "2a00:1450:4007:80e::200e",
    "2606:4700::1111",
  ])("laisse l'adresse publique %s", address => {
    expect(addressRefusal(address)).toBeNull();
  });

  it("refuse ce qui n'est pas une adresse IP, ou une IPv6 avec une zone", () => {
    expect(addressRefusal("localhost")).toBe("not_an_address");
    expect(addressRefusal("fe80::1%eth0")).not.toBeNull();
    expect(addressRefusal("")).toBe("not_an_address");
  });
});

describe("ipv4FromHost (formes numériques d'une IPv4, comme un navigateur)", () => {
  it.each([
    ["127.0.0.1", "127.0.0.1"],
    ["127.1", "127.0.0.1"],
    ["127.0.1", "127.0.0.1"],
    ["2130706433", "127.0.0.1"],
    ["0x7f000001", "127.0.0.1"],
    ["0x7f.0.0.1", "127.0.0.1"],
    ["0177.0.0.1", "127.0.0.1"],
    ["0177.1", "127.0.0.1"],
    ["017700000001", "127.0.0.1"],
    ["0xa9.0xfe.0xa9.0xfe", "169.254.169.254"],
    ["169.254.43518", "169.254.169.254"],
    ["10.0.0.1.", "10.0.0.1"],
    ["0", "0.0.0.0"],
    ["0x", "0.0.0.0"],
  ])("lit %s comme %s", (host, address) => {
    expect(ipv4FromHost(host)).toBe(address);
  });

  it("dit « invalid » d'une forme numérique impossible, null d'un nom", () => {
    expect(ipv4FromHost("256.0.0.1")).toBe("invalid");
    expect(ipv4FromHost("1.2.3.4.5")).toBe("invalid");
    expect(ipv4FromHost("1.2.3.08")).toBe("invalid");
    expect(ipv4FromHost("4294967296")).toBe("invalid");
    expect(ipv4FromHost("clinique.fr")).toBeNull();
    expect(ipv4FromHost("10.0.0.1x")).toBeNull();
  });
});

describe("hostRefusal (hôtes d'URL)", () => {
  it.each([
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0x7f000001",
    "0177.0.0.1",
    "169.254.169.254",
    "93.184.216.34",
    "[::1]",
    "[::ffff:10.0.0.1]",
    "::1",
    "256.1.1.1",
  ])("refuse l'adresse IP littérale %s", host => {
    expect(hostRefusal(host)).toBe("ip_literal");
  });

  it.each([
    ["localhost", "single_label"],
    ["intranet", "single_label"],
    ["api.localhost", "reserved_name:localhost"],
    ["imprimante.local", "reserved_name:local"],
    ["metadata.google.internal", "reserved_name:internal"],
    ["routeur.home.arpa", "reserved_name:arpa"],
    ["cache.onion", "reserved_name:onion"],
    ["abcdefghijklmnop.onion", "reserved_name:onion"],
    ["site.test", "reserved_name:test"],
    ["site.example", "reserved_name:example"],
    ["nas.lan", "reserved_name:lan"],
    ["serveur.corp", "reserved_name:corp"],
    ["", "host_empty"],
    ["exa mple.fr", "host_invalid"],
    ["-tiret.fr", "host_invalid"],
  ])("refuse %s (%s)", (host, code) => {
    expect(hostRefusal(host)).toBe(code);
  });

  it.each([
    "linkedin.com",
    "www.linkedin.com",
    "fr.linkedin.com",
    "lnkd.in",
    "media.licdn.com",
    "facebook.com",
    "m.facebook.com",
    "instagram.com",
    "x.com",
    "twitter.com",
    "t.co",
    "tiktok.com",
    "youtube.com",
    "viadeo.com",
    "xing.com",
  ])("refuse le réseau social %s", host => {
    expect(hostRefusal(host)).toBe("social_network");
    expect(isSocialNetworkHost(host)).toBe(true);
  });

  it("laisse un site d'établissement, en minuscules ou non, avec un point final", () => {
    expect(hostRefusal("clinique-des-lilas.fr")).toBeNull();
    expect(hostRefusal("www.hopital-exemple.fr")).toBeNull();
    expect(hostRefusal("Hopital-Exemple.FR")).toBeNull();
    expect(hostRefusal("xn--hpital-dva.fr")).toBeNull();
    expect(hostRefusal("hopital.ae.")).toBeNull();
    expect(isSocialNetworkHost("notlinkedin.com")).toBe(false);
  });

  it("tient un site au « www. » près", () => {
    expect(sameSite("www.clinique.fr", "clinique.fr")).toBe(true);
    expect(sameSite("clinique.fr.", "WWW.clinique.fr")).toBe(true);
    expect(sameSite("cdn.clinique.fr", "clinique.fr")).toBe(false);
    expect(sameSite("clinique.fr.evil.fr", "clinique.fr")).toBe(false);
  });

  it("n'a rien demandé au réseau", () => {
    expect(network.refused).toEqual([]);
  });
});
