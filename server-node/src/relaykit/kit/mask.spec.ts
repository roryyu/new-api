/**
 * `MaskSensitiveInfo` against the Go truth table.
 *
 * The cases and expectations are transcribed from
 * `relaykit/relayconvert/kitutil/mask_test.go` (22 cases) so the Node port is
 * held to the same sentences the Go gateway produces. A masked line is what a
 * client or an operator log shows after an upstream failure, and the cases that
 * must stay unchanged (`items[0] and [1:2]`, `gpt-4.1`, `support@example.org`)
 * are as much a contract as the ones that must be masked.
 */

import { maskSensitiveInfo } from './mask';
import { ipIsV4Representable, parseAddr, parseCidr, parseIp, trustedProxyError } from './net-ip';
import { parseGoUrl, parseQueryKeys } from './go-url';

interface MaskCase {
  name: string;
  upstreamUrls: string[];
  input: string;
  want: string;
}

const CASES: MaskCase[] = [
  {
    name: 'no upstream address leaves hosts readable but masks IPs',
    upstreamUrls: ['', ''],
    input: `Post "https://api.upstream.example.com/v1/chat/completions": dial tcp 10.0.0.1:443: connect: connection refused`,
    want: `Post "https://api.upstream.example.com/v1/chat/completions": dial tcp ***.***.***.***:443: connect: connection refused`,
  },
  {
    name: 'bracketed IPv6 addresses are masked without an upstream address',
    upstreamUrls: [],
    input: `dial tcp [2a01:4f8::1]:443: i/o timeout; lookup api.example.com on [::1]:53; dial tcp [fe80::1%eth0]:443; dial tcp [::ffff:10.0.0.1]:443; items[0] and [1:2] stay`,
    want: `dial tcp [***]:443: i/o timeout; lookup api.example.com on [***]:53; dial tcp [***]:443; dial tcp [***]:443; items[0] and [1:2] stay`,
  },
  {
    name: 'IPv6 upstream base URL in a WebSocket dial error',
    upstreamUrls: ['http://[2001:db8::1]:8080'],
    input: `dial failed to ws://[2001:db8::1]:8080/v1/realtime: dial tcp [2001:db8::1]:8080: connect: connection refused`,
    want: `dial failed to ws://***:8080/***/***: dial tcp [***]:8080: connect: connection refused`,
  },
  {
    name: 'no upstream address still masks API key values',
    upstreamUrls: [],
    input: `invalid api_key:AIzaSyAAAaUooTUni8AdaOkSRMda30n_Q4vrV70`,
    want: `invalid api_key:***`,
  },
  {
    name: 'query values carry credentials on any host',
    upstreamUrls: ['https://custom.base.example'],
    input: `Post "https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=id-1&client_secret=secret-1": dial tcp: i/o timeout, see https://docs.example.org/errors?lang=en#retry`,
    want: `Post "https://aip.baidubce.com/oauth/2.0/token?client_id=***&client_secret=***&grant_type=***": dial tcp: i/o timeout, see https://docs.example.org/errors?lang=***#retry`,
  },
  {
    name: 'parentheses inside a URL keep its query masked',
    upstreamUrls: [],
    input: `failed to download https://cdn.example/image(1).png?token=secret (status 403)`,
    want: `failed to download https://cdn.example/image(1).png?token=*** (status 403)`,
  },
  {
    name: 'trailing parenthesis stays outside the masked URL',
    upstreamUrls: [],
    input: `(see https://cdn.example/a?sig)`,
    want: `(see https://cdn.example/a?sig=***)`,
  },
  {
    name: 'mixed trailing punctuation and parentheses are trimmed together',
    upstreamUrls: [],
    input: `(https://cdn.example/a?token=1&sig). ('https://cdn.example/a?sig') (https://cdn.example/a?sig.)`,
    want: `(https://cdn.example/a?sig=***&token=***). ('https://cdn.example/a?sig=***') (https://cdn.example/a?sig=***.)`,
  },
  {
    name: 'trailing parentheses on an upstream URL',
    upstreamUrls: ['https://wiki.upstream.example.com'],
    input: `(see https://wiki.upstream.example.com/Go_(lang)?k=v)).`,
    want: `(see https://***.com/***?k=***)).`,
  },
  {
    name: "apostrophes inside a URL keep its query and userinfo masked",
    upstreamUrls: [],
    input: `failed to download https://cdn.example/John's-photo.png?token=secret from 'https://o'neil:pw@cdn.example/a?sig=1'`,
    want: `failed to download https://cdn.example/John's-photo.png?token=*** from 'https://***@cdn.example/a?sig=***'`,
  },
  {
    name: 'userinfo is masked on any host',
    upstreamUrls: [],
    input: `downloading https://alice:secret@cdn.example/file.png and https://bob@cdn.example/a?sig=1`,
    want: `downloading https://***@cdn.example/file.png and https://***@cdn.example/a?sig=***`,
  },
  {
    name: 'query values are masked without an upstream address',
    upstreamUrls: [],
    input: `request to https://generativelanguage.googleapis.com/v1beta/models?key=AIza-secret failed`,
    want: `request to https://generativelanguage.googleapis.com/v1beta/models?key=*** failed`,
  },
  {
    name: 'upstream URL, its IP and other URLs',
    upstreamUrls: ['https://api.upstream.example.com/openai'],
    input: `request to https://api.upstream.example.com/openai/v1/chat/completions?key=secret failed: dial tcp 10.0.0.1:443: i/o timeout, see https://docs.example.org/errors`,
    want: `request to https://***.com/***/***/***/***?key=*** failed: dial tcp ***.***.***.***:443: i/o timeout, see https://docs.example.org/errors`,
  },
  {
    name: 'bare upstream host in a DNS error',
    upstreamUrls: ['https://API.Upstream.example.com'],
    input: `dial tcp: lookup api.upstream.example.com: no such host`,
    want: `dial tcp: lookup ***.***.***.com: no such host`,
  },
  {
    name: 'fully qualified base URL with a trailing dot',
    upstreamUrls: ['https://private.example.com./v1'],
    input: `request to https://private.example.com./v1/responses failed: dial tcp: lookup private.example.com.: no such host`,
    want: `request to https://***.com/***/*** failed: dial tcp: lookup ***.***.com.: no such host`,
  },
  {
    name: 'base URL saved without a scheme',
    upstreamUrls: ['relay.example.co.uk'],
    input: `request to https://relay.example.co.uk/v1/messages failed: EOF`,
    want: `request to https://***.co.uk/***/*** failed: EOF`,
  },
  {
    name: 'quoted URL keeps its delimiters and trailing punctuation',
    upstreamUrls: ['https://api.upstream.example.com'],
    input: `Post "https://api.upstream.example.com/v1/chat/completions": EOF; retry https://api.upstream.example.com/v1/models.`,
    want: `Post "https://***.com/***/***/***": EOF; retry https://***.com/***/***.`,
  },
  {
    name: 'port does not hide a country-code TLD',
    upstreamUrls: ['https://relay.example.co.uk:8443'],
    input: `request to https://relay.example.co.uk:8443/v1/messages failed`,
    want: `request to https://***.co.uk:8443/***/*** failed`,
  },
  {
    name: 'IP upstream host is fully masked',
    upstreamUrls: ['http://10.0.0.1:8080'],
    input: `request to http://10.0.0.1:8080/v1/chat failed`,
    want: `request to http://***.***.***.***:8080/***/*** failed`,
  },
  {
    name: 'requested origin of an absolute route besides the base URL',
    upstreamUrls: ['https://api.upstream.example.com', 'wss://realtime.private.example.net'],
    input: `dial failed to wss://realtime.private.example.net/v1/responses: dial tcp: lookup realtime.private.example.net: no such host`,
    want: `dial failed to wss://***.net/***/***: dial tcp: lookup ***.***.***.net: no such host`,
  },
  {
    name: 'subdomain upstream is masked whole before its parent base host',
    upstreamUrls: ['https://api.example.com', 'wss://tenant.api.example.com'],
    input: `dial tcp: lookup tenant.api.example.com: no such host`,
    want: `dial tcp: lookup ***.***.***.com: no such host`,
  },
  {
    name: 'other domains and dotted identifiers stay readable',
    upstreamUrls: ['https://api.upstream.example.com'],
    input: `Unknown event response.output_text.delta from model gpt-4.1, contact support@example.org`,
    want: `Unknown event response.output_text.delta from model gpt-4.1, contact support@example.org`,
  },
];

describe('maskSensitiveInfo', () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      expect(maskSensitiveInfo(testCase.input, ...testCase.upstreamUrls)).toBe(testCase.want);
    });
  }
});

describe('netip address parsing', () => {
  it('rejects what net.ParseIP rejects', () => {
    expect(parseIp('bogus')).toBeNull();
    expect(parseIp('1.2.3.4.5')).toBeNull();
    expect(parseIp('010.1.1.1')).toBeNull(); // an octet with a leading zero
    expect(parseIp('256.1.1.1')).toBeNull();
    expect(parseIp('1:2')).toBeNull(); // address string too short
    expect(parseIp('fe80::1%eth0')).toBeNull(); // net.ParseIP refuses a zone
    expect(parseIp('127.0.0.1:8080')).toBeNull(); // a port is not part of an IP
    expect(parseAddr('fe80::1%eth0')).not.toBeNull(); // netip.ParseAddr accepts it
  });

  it('accepts the forms the gateway configures', () => {
    expect(parseIp('10.0.0.1')).toEqual({ family: 'ipv4', v4Representable: true, zone: '' });
    expect(parseIp('::1')).toEqual({ family: 'ipv6', v4Representable: false, zone: '' });
    expect(parseIp('fc00::')).toEqual({ family: 'ipv6', v4Representable: false, zone: '' });
    expect(parseIp('2001:db8:0:0:1:2:3:4')).not.toBeNull();
  });

  it('treats the ::ffff: dotted-quad form as 4-representable', () => {
    expect(ipIsV4Representable('10.0.0.1')).toBe(true);
    expect(ipIsV4Representable('::ffff:10.0.0.1')).toBe(true);
    expect(ipIsV4Representable('::10.0.0.1')).toBe(false);
    expect(ipIsV4Representable('2001:db8::1')).toBe(false);
  });

  it('bounds a prefix by the family it names', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({
      ip: { family: 'ipv4', v4Representable: true, zone: '' },
      bits: 8,
    });
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('::1/129')).toBeNull();
    expect(parseCidr('10.0.0.0/x')).toBeNull();
    expect(parseCidr('10.0.0.0')).toBeNull();
    expect(parseCidr('fe80::1%eth0/64')).toBeNull();
  });

  it('answers with Gin v1.9.1 prepareTrustedCIDRs errors', () => {
    expect(trustedProxyError('10.0.0.0/8')).toBeNull();
    expect(trustedProxyError('::1')).toBeNull();
    expect(trustedProxyError('bogus')).toBe('IP address "bogus"');
    expect(trustedProxyError('1.2.3.4/33')).toBe('CIDR address "1.2.3.4/33"');
  });
});

describe('go url parsing', () => {
  it('splits the fields the masker reads', () => {
    expect(parseGoUrl('https://api.openai.com:8443/v1/chat?key=1#frag')).toEqual({
      scheme: 'https',
      host: 'api.openai.com',
      port: '8443',
      path: '/v1/chat',
      rawQuery: 'key=1',
      fragment: 'frag',
      hasUserinfo: false,
    });
    expect(parseGoUrl('http://[2001:db8::1]:8080/v1/realtime')).toEqual({
      scheme: 'http',
      host: '2001:db8::1',
      port: '8080',
      path: '/v1/realtime',
      rawQuery: '',
      fragment: '',
      hasUserinfo: false,
    });
    // A base URL saved without a scheme still names a host.
    expect(parseGoUrl('//relay.example.co.uk')?.host).toBe('relay.example.co.uk');
    expect(parseGoUrl('https://bob@cdn.example/a')?.hasUserinfo).toBe(true);
    // A bad percent escape in the path is a parse error, as in net/url.
    expect(parseGoUrl('https://cdn.example/a%zz')).toBeNull();
    expect(parseGoUrl('https://[2001:db8::1/v1')).toBeNull();
  });

  it('decodes a path the way u.Path does', () => {
    expect(parseGoUrl('https://h/a%2Fb/c')?.path).toBe('/a/b/c');
  });

  it('keeps ParseQuery failures visible', () => {
    expect(parseQueryKeys('grant_type=a&client_id=b')).toEqual(['grant_type', 'client_id']);
    expect(parseQueryKeys('a+b=1')).toEqual(['a b']);
    expect(parseQueryKeys('sig')).toEqual(['sig']);
    expect(parseQueryKeys('&')).toEqual([]);
    expect(parseQueryKeys('a=1;b=2')).toBeNull(); // semicolon separator
    expect(parseQueryKeys('a=%zz')).toBeNull(); // invalid escape
  });
});
