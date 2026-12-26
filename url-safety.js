// url-safety.js (root directory)
// Destination checks for requests the background service worker makes on behalf
// of the extension (remote image fetching). The service worker holds the
// extension's <all_urls> host permission, which lets it reach hosts that a web
// page could not, so image URLs - which can be influenced by a web page or by a
// prompt-injected model reply - must never be allowed to point it at the
// user's own machine or network (localhost services, router admin pages, cloud
// metadata endpoints such as http://169.254.169.254/ ...).
//
// Page images are deliberately NOT fetched here: they are fetched in the
// page's own context (see page-images.js), which lends out no privilege and
// therefore needs no allowlist. This gate covers the worker's FETCH_IMAGE
// channel: model-provided reply images (checkReplyImageUrl, the stricter gate)
// and user-dropped image URLs (checkImageUrl).
//
// Pure functions, no chrome.* calls, so they can be unit-tested in Node.
//
// Browser extensions do not expose a reliable DNS-resolution-and-pinning API.
// Therefore arbitrary hostnames must never be fetched by this privileged worker.
// The allowlist below contains exact, vendor-controlled image hostnames only;
// no wildcard subdomains, arbitrary ports, redirects, or private-network
// exceptions are permitted. Public IP literals are safe from DNS rebinding and
// are independently checked against non-public address ranges.

// ---------- IPv4 ----------
function parseIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

// Non-public IPv4 space: "this" network, private (RFC 1918), CGNAT, loopback,
// link-local (includes 169.254.169.254 cloud metadata), IETF/documentation
// ranges, benchmarking, multicast, reserved and broadcast.
function isNonPublicIPv4([a, b, c]) {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

// ---------- IPv6 ----------
// Returns eight 16-bit groups, or null if `text` is not a valid IPv6 literal.
export function parseIPv6(text) {
  let s = text;
  let tail = [];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const octets = parseIPv4(v4[1]);
    if (!octets) return null;
    tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    s = s.slice(0, -v4[1].length) + '0:0';
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part) => (part === '' ? [] : part.split(':'));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const groupCount = head.length + rest.length;
  if (halves.length === 1 ? groupCount !== 8 : groupCount > 7) return null;
  const all = halves.length === 2 ? [...head, ...Array(8 - groupCount).fill('0'), ...rest] : head;
  if (!all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const groups = all.map((g) => parseInt(g, 16));
  if (tail.length) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}

function embeddedIPv4(g6, g7) {
  return [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255];
}

function isNonPublicIPv6(g) {
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 7) && g[7] <= 1) return true; // :: (unspecified) and ::1 (loopback)
  if (zeros(0, 6)) return isNonPublicIPv4(embeddedIPv4(g[6], g[7])); // IPv4-compatible ::a.b.c.d
  if (zeros(0, 5) && g[5] === 0xffff) return isNonPublicIPv4(embeddedIPv4(g[6], g[7])); // IPv4-mapped ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isNonPublicIPv4(embeddedIPv4(g[6], g[7])); // NAT64 64:ff9b::/96
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) return true; // local-use NAT64 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x0100 && zeros(1, 4)) return true; // discard-only 100::/64 (RFC 6666)
  if (g[0] === 0x2002) return isNonPublicIPv4(embeddedIPv4(g[1], g[2])); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 2 && g[2] === 0) return true; // benchmarking 2001:2::/48 (RFC 5180)
  if (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) return true; // ORCHID / ORCHIDv2
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true; // documentation 3fff::/20 (RFC 9637)
  if (g[0] === 0x5f00) return true; // SRv6 5f00::/16 (RFC 9602)
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

// ---------- Hostnames ----------
const LOCAL_NAME_SUFFIXES = [
  '.localhost', '.local', '.localdomain', '.internal', '.intranet', '.lan', '.home.arpa',
  // Names that are reserved or commonly used only inside private networks
  // (RFC 2606 / 6761 reserved TLDs, ICANN name-collision labels, Windows
  // domains, Tailscale MagicDNS).
  '.corp', '.home', '.private', '.domain', '.workgroup', '.test', '.example', '.invalid', '.ts.net',
  // Wildcard-DNS services that resolve a name embedding any IP (best effort).
  '.nip.io', '.sslip.io', '.xip.io', '.traefik.me', '.localtest.me', '.lvh.me',
];
// The bare wildcard-DNS domains resolve to 127.0.0.1 themselves, exactly
// like their subdomains (nip.io/sslip.io/xip.io/traefik.me); a bare domain
// has no dot-separated suffix for LOCAL_NAME_SUFFIXES to catch.
const LOCAL_NAMES = new Set(['localhost', 'localtest.me', 'lvh.me', 'nip.io', 'sslip.io', 'xip.io', 'traefik.me']);

// Exact hostnames only. Do not replace this with suffix matching: tenant-owned
// subdomains and wildcard DNS would reintroduce attacker-controlled DNS names.
const TRUSTED_IMAGE_HOSTS = new Set([
  'cdn.discordapp.com',
  'cdn.jsdelivr.net',
  'cdn.shopify.com',
  'i.imgur.com',
  'i.pinimg.com',
  'images-na.ssl-images-amazon.com',
  'images.ctfassets.net',
  'images.pexels.com',
  'images.unsplash.com',
  'lh3.googleusercontent.com',
  'm.media-amazon.com',
  'pbs.twimg.com',
  'raw.githubusercontent.com',
  'upload.wikimedia.org',
]);

function isPublicIpLiteral(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIPv6(host.slice(1, -1));
    return Boolean(groups && !isNonPublicIPv6(groups));
  }
  const octets = parseIPv4(host);
  return Boolean(octets && !isNonPublicIPv4(octets));
}

// True when `hostname` (as returned by URL.hostname, which already normalises
// decimal/hex/octal IPv4 spellings and IPv6 forms) names this machine, a private
// or reserved network, or an unqualified intranet name - i.e. anything that is
// not an ordinary public internet host.
export function isNonPublicHost(hostname) {
  let host = String(hostname || '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIPv6(host.slice(1, -1));
    return groups ? isNonPublicIPv6(groups) : true;
  }
  host = host.replace(/\.+$/, '');
  if (!host) return true;
  const v4 = parseIPv4(host);
  if (v4) return isNonPublicIPv4(v4);
  if (/^[\d.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true; // odd numeric spelling the URL parser did not normalise
  if (!host.includes('.')) return true; // single-label name: localhost, router, nas, intranet ...
  if (LOCAL_NAMES.has(host)) return true;
  return LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

// Decides whether the privileged service worker may fetch `rawUrl` as an image.
// A public hostname is still unsafe to resolve here: DNS rebinding can make it
// resolve to a private address after the string-level check. Since extensions
// cannot pin fetch() to a verified DNS result, only exact, vetted image hosts
// and public IP literals (which require no DNS lookup) are allowed.
export function checkImageUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  // Only default ports are permitted. URL.port is empty for an implicit or
  // explicitly written default port, and non-empty for every non-default port.
  if (url.port) return null;

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (isNonPublicHost(host)) return null;
  if (isPublicIpLiteral(host)) return url;
  if (TRUSTED_IMAGE_HOSTS.has(host)) return url;
  return null;
}

// True for the exact, vetted image hosts above (a trailing dot is ignored).
export function isTrustedImageHost(hostname) {
  return TRUSTED_IMAGE_HOSTS.has(String(hostname || '').toLowerCase().replace(/\.+$/, ''));
}

// The stricter gate for an image that comes out of a MODEL REPLY. Such an
// address can be written by a web page (prompt injection), so it is held to the
// vetted hosts only. checkImageUrl() above also lets a public IP literal
// through - nothing resolves it, so it cannot be rebound - but a literal is
// still a server the author of the reply can run, and the request carries
// everything the injected prompt put into the address: the PATH as well as the
// query. A dropped image URL is something the user chose themselves and keeps
// using checkImageUrl().
export function checkReplyImageUrl(rawUrl) {
  const url = checkImageUrl(rawUrl);
  return url && isTrustedImageHost(url.hostname) ? url : null;
}

// Hostname of any URL, for display and as a key.
export function hostOf(url) {
  try {
    return new URL(String(url || "")).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return "";
  }
}
