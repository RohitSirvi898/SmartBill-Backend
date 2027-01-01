import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { beforeAll, afterAll, afterEach, jest } from '@jest/globals';

let mongoReplSet: MongoMemoryReplSet;

jest.setTimeout(30000);

// Mock environment variables and disable external integrations during tests
process.env.NODE_ENV = 'test';
process.env.ENABLE_BILLING_CRON = 'false';
process.env.TWILIO_ACCOUNT_SID = 'AC_test_account_sid';
process.env.TWILIO_AUTH_TOKEN = 'test_auth_token';
process.env.TWILIO_VERIFY_SERVICE_SID = 'test_service_sid';
process.env.JWT_SECRET = 'test_jwt_secret';
process.env.ACCESS_TOKEN_SECRET = 'test_access_secret';
process.env.REFRESH_TOKEN_SECRET = 'test_refresh_secret';
process.env.ACCESS_TOKEN_EXPIRY = '15m';
process.env.REFRESH_TOKEN_EXPIRY = '7d';
process.env.REFRESH_TOKEN_EXPIRY_DAYS = '7';
process.env.AWS_REGION = 'ap-south-1';
process.env.AWS_ACCESS_KEY_ID = 'test_access_key';
process.env.AWS_SECRET_ACCESS_KEY = 'test_secret_key';
process.env.AWS_S3_BUCKET_NAME = 'test-smartbill-bucket';

beforeAll(async () => {
    mongoReplSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    const mongoUri = mongoReplSet.getUri();
    await mongoose.connect(mongoUri);
});

afterAll(async () => {
    await mongoose.disconnect();
    await mongoReplSet.stop({ doCleanup: true, force: true });
});

afterEach(async () => {
    const collections = mongoose.connection.collections;
    for (const key in collections) {
        const collection = collections[key];
        await collection.deleteMany({});
    }
});
