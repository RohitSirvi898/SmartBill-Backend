import { describe, it, expect } from '@jest/globals';
import request from 'supertest';
import app from '../app.js';
import { UserModel } from '../models/User/index.js';
import { assertRuntimeEnv, validateRuntimeEnv } from '../config/env.js';

describe('Phase 5A.1/5A.2 — Runtime Env Validation & Atomic FCM Registration Safety', () => {
  it('validates required env vars per role without exposing values', () => {
    const apiMissing = validateRuntimeEnv('api', {});
    expect(apiMissing.ok).toBe(false);
    expect(apiMissing.missing).toEqual(
      expect.arrayContaining([
        'MONGODB_URL',
        'ACCESS_TOKEN_SECRET',
        'AWS_REGION',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_S3_BUCKET_NAME',
        'TWILIO_ACCOUNT_SID',
        'TWILIO_AUTH_TOKEN',
        'TWILIO_VERIFY_SERVICE_SID',
      ]),
    );
    expect(() => assertRuntimeEnv('worker', {})).toThrow(/GEMINI_API_KEY/);

    const workerValid = validateRuntimeEnv('worker', {
      MONGODB_URL: 'mongodb://127.0.0.1:27017/test',
      AWS_REGION: 'ap-south-1',
      AWS_ACCESS_KEY_ID: 'fake-id',
      AWS_SECRET_ACCESS_KEY: 'fake-secret',
      AWS_S3_BUCKET_NAME: 'fake-bucket',
      GEMINI_API_KEY: 'fake-gemini',
    });
    expect(workerValid.ok).toBe(true);
    expect(workerValid.missing).toEqual([]);
  });

  it('conditionally clears fcmToken atomically using token AND registrationId', async () => {
    const user = await UserModel.create({
      phone: '9400000001',
      user_name: 'FCM Test',
      business_name: 'Test Biz',
    });
    const token = user.generateAccessToken();

    // Register initial token -> receives registration ID 1
    const reg1 = await request(app)
      .post('/api/v1/users/update-fcm-token')
      .set('Authorization', `Bearer ${token}`)
      .send({ fcmToken: 'same-device-token' });
    expect(reg1.status).toBe(200);
    const regId1 = reg1.body.data.fcmRegistrationId;
    expect(typeof regId1).toBe('string');

    // Same-account re-login registers the IDENTICAL FCM token -> receives new registration ID 2
    const reg2 = await request(app)
      .post('/api/v1/users/update-fcm-token')
      .set('Authorization', `Bearer ${token}`)
      .send({ fcmToken: 'same-device-token' });
    expect(reg2.status).toBe(200);
    const regId2 = reg2.body.data.fcmRegistrationId;
    expect(regId2).not.toBe(regId1);

    // Delayed cleanup from old session carrying SAME token but OLD registrationId MUST NOT clear!
    const staleRes = await request(app)
      .post('/api/v1/users/update-fcm-token')
      .set('Authorization', `Bearer ${token}`)
      .send({
        fcmToken: null,
        expectedToken: 'same-device-token',
        expectedRegistrationId: regId1,
      });
    expect(staleRes.status).toBe(200);
    expect(staleRes.body.data.cleared).toBe(false);
    const afterStale = await UserModel.findById(user._id);
    expect(afterStale?.fcmToken).toBe('same-device-token');
    expect(afterStale?.fcmRegistrationId).toBe(regId2);

    // Matching BOTH token AND registrationId DOES clear both fields
    const matchRes = await request(app)
      .post('/api/v1/users/update-fcm-token')
      .set('Authorization', `Bearer ${token}`)
      .send({
        fcmToken: null,
        expectedToken: 'same-device-token',
        expectedRegistrationId: regId2,
      });
    expect(matchRes.status).toBe(200);
    expect(matchRes.body.data.cleared).toBe(true);
    const afterMatch = await UserModel.findById(user._id);
    expect(afterMatch?.fcmToken).toBeNull();
    expect(afterMatch?.fcmRegistrationId).toBeNull();
  });
});
