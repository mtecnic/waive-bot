import { describe, expect, it } from 'vitest';
import { awsRegionOf, canonicalPath, canonicalQuery, parseAwsKeyPair, signAwsRequest } from '../../../src/providers/aws/sigv4';

/**
 * Vectors from AWS's own published SigV4 test suite (awslabs/aws-c-auth,
 * tests/aws-signing-test-suite/v4: get-vanilla-query and
 * post-x-www-form-urlencoded; Apache-2.0), as the earlier project's tests used them. The credentials are the suite's published
 * example values, not anybody's keys.
 */
const SUITE = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service', now: new Date(Date.UTC(2015, 7, 30, 12, 36, 0)) };

describe('SigV4 (P-309)', () => {
  it('get-vanilla-query from the official suite', () => {
    expect(signAwsRequest({ ...SUITE, method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: '' })).toEqual({
      'x-amz-date': '20150830T123600Z',
      authorization:
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    });
  });

  it('post-x-www-form-urlencoded from the official suite: a body, and a body digest header signed like any other', () => {
    const body = 'Param1=value1';
    const headers = signAwsRequest({
      ...SUITE,
      method: 'post',
      url: 'https://example.amazonaws.com/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': '13', 'x-amz-content-sha256': '9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e' },
      body: new TextEncoder().encode(body),
    });
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date, Signature=d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b',
    );
  });

  it('a session token is signed and sent', () => {
    const headers = signAwsRequest({ method: 'POST', url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/a%3Ab/converse-stream', headers: { 'content-type': 'application/json' }, body: '{"x":1}', region: 'us-east-1', service: 'bedrock', accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'TOKEN', now: SUITE.now });
    expect(headers['x-amz-security-token']).toBe('TOKEN');
    expect(headers.authorization).toContain('SignedHeaders=content-type;host;x-amz-date;x-amz-security-token');
    expect(headers.authorization).toContain('Credential=AK/20150830/us-east-1/bedrock/aws4_request');
  });

  it('the model id in the path is encoded once more for the canonical form, and the query is sorted', () => {
    expect(canonicalPath('/model/a%3Ab/converse')).toBe('/model/a%253Ab/converse');
    expect(canonicalPath('')).toBe('/');
    expect(canonicalPath('/a b/~x')).toBe('/a%20b/~x');
    expect(canonicalQuery('b=2&a=1')).toBe('a=1&b=2');
    expect(canonicalQuery('a=2&a=1&flag')).toBe('a=1&a=2&flag=');
    expect(canonicalQuery('')).toBe('');
  });

  it('the signature depends on every part that is signed, and on nothing else', () => {
    const base = { ...SUITE, method: 'POST', url: 'https://example.amazonaws.com/x?b=2&a=1', headers: { 'content-type': 'application/json' }, body: '{}' };
    const signature = (input: Parameters<typeof signAwsRequest>[0]): string => /Signature=([0-9a-f]{64})$/.exec(signAwsRequest(input).authorization ?? '')?.[1] ?? '';
    const reference = signature(base);
    expect(reference).toMatch(/^[0-9a-f]{64}$/);
    expect(signature({ ...base, url: 'https://example.amazonaws.com/x?a=1&b=2' })).toBe(reference);
    expect(signature({ ...base, headers: { 'Content-Type': '  application/json  ' } })).toBe(reference);
    for (const changed of [{ body: '{} ' }, { method: 'PUT' }, { url: 'https://example.amazonaws.com/y?b=2&a=1' }, { region: 'eu-west-1' }, { service: 'bedrock' }, { secretAccessKey: 'other' }, { now: new Date(SUITE.now.getTime() + 1000) }, { headers: { 'content-type': 'text/plain' } }]) {
      expect(signature({ ...base, ...changed })).not.toBe(reference);
    }
  });

  it('reads a saved key pair, with or without a session token, and nothing that is not one', () => {
    expect(parseAwsKeyPair('AKIDEXAMPLE0000000:wJalr/K7+bPx')).toEqual({ accessKeyId: 'AKIDEXAMPLE0000000', secretAccessKey: 'wJalr/K7+bPx' });
    expect(parseAwsKeyPair(' ASIAEXAMPLE0000000:secret:token+/= \n')).toEqual({ accessKeyId: 'ASIAEXAMPLE0000000', secretAccessKey: 'secret', sessionToken: 'token+/=' });
    for (const bad of ['', 'just-a-key', 'short:secret', 'AKIDEXAMPLE0000000:', 'AKIDEXAMPLE0000000:a b', 'AKIDEXAMPLE0000000:a:b:c']) expect(parseAwsKeyPair(bad)).toBeNull();
  });

  it('reads the region from a service address, and falls back for any other', () => {
    expect(awsRegionOf('https://bedrock-runtime.eu-west-1.amazonaws.com')).toBe('eu-west-1');
    expect(awsRegionOf('https://bedrock.ap-southeast-2.amazonaws.com/foundation-models')).toBe('ap-southeast-2');
    expect(awsRegionOf('https://bedrock-runtime.us-gov-west-1.amazonaws.com')).toBe('us-gov-west-1');
    expect(awsRegionOf('http://127.0.0.1:4000')).toBe('us-east-1');
    expect(awsRegionOf('not an address')).toBe('us-east-1');
  });
});
