import { expect } from 'chai';
import nock from 'nock';
import sinon from 'sinon';
import { EdgeTokenClient } from './edge-token-client';
import { RouteHandlerTokenClient } from './route-handler-token-client';
import { CommerceError } from '../errors';

const EDGE = 'https://edge.test';
const contextId = 'ctx-123';

const registration = {
  username: 'jane',
  password: 'S3cret!pass',
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  xp: { newsletter: true },
};

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('token client account operations', () => {
  afterEach(() => nock.cleanAll());

  describe('EdgeTokenClient', () => {
    it('should log in with the password grant', async () => {
      let body = '';
      nock(EDGE)
        .post('/oc/storefront/oauth/token', (b) => {
          body = typeof b === 'string' ? b : new URLSearchParams(b).toString();
          return true;
        })
        .reply(200, { access_token: 'reg-at', refresh_token: 'rt', expires_in: 600 });

      const result = await new EdgeTokenClient({ contextId, edgeUrl: EDGE }).login({
        username: 'jane',
        password: 'pw',
      });

      const params = new URLSearchParams(body);
      expect(params.get('grant_type')).to.equal('password');
      expect(params.get('username')).to.equal('jane');
      expect(params.get('password')).to.equal('pw');
      expect(params.has('client_id')).to.equal(false);
      expect(result.session).to.include({
        accessToken: 'reg-at',
        refreshToken: 'rt',
        userType: 'registered',
      });
    });

    it('should surface rejected credentials as an OrderCloud error', async () => {
      nock(EDGE)
        .post('/oc/storefront/oauth/token')
        .reply(400, { error: 'invalid_grant', error_description: 'Invalid credentials' });

      const error = await new EdgeTokenClient({ contextId, edgeUrl: EDGE })
        .login({ username: 'jane', password: 'bad' })
        .catch((e) => e);

      expect(error).to.be.instanceOf(CommerceError);
      expect(error).to.include({ status: 400, code: 'invalid_grant', source: 'ordercloud' });
      expect(error.message).not.to.include('bad');
    });

    it('should register with anonUserToken and then sign in for a refresh token', async () => {
      let registerBody: Record<string, unknown> | undefined;
      nock(EDGE)
        .put('/oc/storefront/v1/me/register', (b) => {
          registerBody = b;
          return true;
        })
        .query({ anonUserToken: 'anon-at' })
        .matchHeader('authorization', 'Bearer anon-at')
        .matchHeader('x-sitecore-contextid', contextId)
        .reply(200, { access_token: 'register-at' })
        .post('/oc/storefront/oauth/token')
        .reply(200, { access_token: 'reg-at', refresh_token: 'rt', expires_in: 600 });

      const result = await new EdgeTokenClient({ contextId, edgeUrl: EDGE }).register(
        registration,
        'anon-at'
      );

      expect(registerBody).to.deep.equal({
        Username: 'jane',
        Password: 'S3cret!pass',
        FirstName: 'Jane',
        LastName: 'Doe',
        Email: 'jane@example.com',
        Active: true,
        xp: { newsletter: true },
      });
      expect(result.session).to.include({ accessToken: 'reg-at', refreshToken: 'rt' });
    });

    it('should fall back to the registration token when the password grant fails', async () => {
      const exp = Math.floor(Date.now() / 1000) + 600;
      const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
      const jwt = `h.${payload}.s`;
      nock(EDGE)
        .put('/oc/storefront/v1/me/register')
        .query(true)
        .reply(200, { access_token: jwt })
        .post('/oc/storefront/oauth/token')
        .reply(400, { error: 'invalid_grant' });

      const result = await new EdgeTokenClient({ contextId, edgeUrl: EDGE }).register(
        registration,
        'anon-at'
      );

      expect(result.session).to.include({ accessToken: jwt, userType: 'registered' });
      expect(result.session.refreshToken).to.equal(undefined);
    });

    it('should surface registration validation errors without calling the token endpoint', async () => {
      const token = nock(EDGE).post('/oc/storefront/oauth/token').reply(200, {});
      nock(EDGE)
        .put('/oc/storefront/v1/me/register')
        .query(true)
        .reply(400, { Errors: [{ ErrorCode: 'User.UsernameMustBeUnique', Message: 'taken' }] });

      const error = await new EdgeTokenClient({ contextId, edgeUrl: EDGE })
        .register(registration, 'anon-at')
        .catch((e) => e);

      expect(error).to.include({ status: 400, code: 'User.UsernameMustBeUnique' });
      expect(token.isDone()).to.equal(false);
    });

    it('should require an anonymous token to register', async () => {
      const error = await new EdgeTokenClient({ contextId, edgeUrl: EDGE })
        .register(registration, undefined)
        .catch((e) => e);
      expect(error).to.include({ code: 'anonymous-session-required', source: 'sdk' });
    });
  });

  describe('RouteHandlerTokenClient', () => {
    const valid = { accessToken: 'at', expiresAt: 123, userType: 'registered' };

    it('should post login credentials to the endpoint', async () => {
      const fetchStub = sinon.stub().resolves(jsonResponse(200, valid));
      const result = await new RouteHandlerTokenClient({ fetch: fetchStub }).login({
        username: 'jane',
        password: 'pw',
      });

      const [url, init] = fetchStub.firstCall.args;
      expect(url).to.equal('/api/commerce/token');
      expect(init.credentials).to.equal('same-origin');
      expect(JSON.parse(init.body)).to.deep.equal({
        action: 'login',
        username: 'jane',
        password: 'pw',
      });
      expect(result).to.deep.equal({
        session: { accessToken: 'at', expiresAt: 123, userType: 'registered' },
        persisted: true,
      });
    });

    it('should post registration details without any token', async () => {
      const fetchStub = sinon.stub().resolves(jsonResponse(200, valid));
      await new RouteHandlerTokenClient({ fetch: fetchStub }).register(registration, 'ignored');

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body).to.deep.equal({ action: 'register', registration });
      expect(JSON.stringify(body)).not.to.include('ignored');
    });

    it('should keep sanitized account error codes and validation errors', async () => {
      const fetchStub = sinon.stub().resolves(
        jsonResponse(401, {
          error: 'invalid_grant',
          error_description: 'Invalid username or password.',
        })
      );
      const error = await new RouteHandlerTokenClient({ fetch: fetchStub })
        .login({ username: 'jane', password: 'bad' })
        .catch((e) => e);
      expect(error).to.include({ source: 'sdk', status: 401, code: 'invalid_grant' });

      const validation = sinon.stub().resolves(
        jsonResponse(400, { Errors: [{ ErrorCode: 'Password.Weak', Message: 'too weak' }] })
      );
      const registerError = await new RouteHandlerTokenClient({ fetch: validation })
        .register(registration, undefined)
        .catch((e) => e);
      expect(registerError).to.include({ source: 'sdk', status: 400, code: 'Password.Weak' });
      expect(registerError.errors).to.deep.equal([{ ErrorCode: 'Password.Weak', Message: 'too weak' }]);
    });
  });
});
