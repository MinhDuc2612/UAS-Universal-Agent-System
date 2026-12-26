import { it, expect } from 'vitest';
import { signHeaders } from '../../src/intelligence/providers/sigv4.js';
import { AwsCredentials } from '../../src/intelligence/providers/cloud-credential.js';
// Public fixtures from awslabs/aws-c-auth/tests/aws-signing-test-suite/v4, 20150830.
const credentials = (token?: string) =>
  new AwsCredentials('AKIDEXAMPLE', 'wJalrXUtnFEMI/K7MDEN' + 'G+bPxRfiCYEXAMPLEKEY', token);
const base = {
  method: 'POST',
  url: 'https://example.amazonaws.com/',
  headers: {},
  body: '',
  region: 'us-east-1',
  service: 'service',
  creds: credentials(),
  now: new Date('2015-08-30T12:36:00Z'),
};
it('matches get-vanilla, form POST with and without signed body headers, and post-sts-header-before', () => {
  expect(signHeaders({ ...base, method: 'GET' }).authorization).toContain(
    'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
  );
  const form = { ...base, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'Param1=value1' };
  expect(signHeaders(form).authorization).toContain(
    'Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a'
  );
  expect(
    signHeaders({
      ...form,
      headers: {
        ...form.headers,
        'Content-Length': '13',
        'x-amz-content-sha256': '9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e',
      },
    }).authorization
  ).toContain('Signature=d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b');
  expect(
    signHeaders({
      ...base,
      creds: credentials(
        'AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQWLWsKWHGBuFqwAeMicRXmxfpSPfIeoIYRqTflfKD8YUuwthAx7mSEI/qkPpKPi/kMcGdQrmGdeehM4IC1NtBmUpp2wUE8phUZampKsburEDy0KPkyQDYwT7WZ0wq5VSXDvp75YU9HFvlRd8Tx6q6fE8YQcHNVXAkiY9q6d+xo0rKwT38xVqr7ZD0u0iPPkUL64lIZbqBAz+scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA=='
      ),
    }).authorization
  ).toContain('Signature=85d96828115b5dc0cfc3bd16ad9e210dd772bbebba041836c64533a82be05ead');
});
it('signs a Bedrock message and refuses paths outside the supported subset', () => {
  const req = {
    ...base,
    url: 'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: '{"model":"anthropic.claude-haiku-4-5","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}',
    service: 'bedrock-mantle',
    creds: credentials('session-token-example'),
  };
  expect(signHeaders(req).authorization).toContain(
    'Signature=218f20040b35acf4111b469d38ee9a7309c619f8e9868e2ae5f1d36b2079ffa1'
  );
  for (const path of ['?a=1', '%20', '#x']) expect(() => signHeaders({ ...req, url: req.url + path })).toThrow();
});
