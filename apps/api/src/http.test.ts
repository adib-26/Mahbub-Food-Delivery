import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app';

const app = createApp();

describe('HTTP API', () => {
  it('answers the health check without a database', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('rejects a sign-in body that fails validation', async () => {
    const response = await request(app).post('/api/auth/login').send({});
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/Invalid request/);
    expect(response.body.details.fieldErrors.email.length).toBeGreaterThan(0);
    expect(response.body.details.fieldErrors.password.length).toBeGreaterThan(0);
  });
});
