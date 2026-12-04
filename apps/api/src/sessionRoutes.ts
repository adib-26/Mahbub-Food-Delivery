import {
  EmailNotVerifiedError,
  WhatsAppConfigError,
  WhatsAppDeliveryError,
  accountRoleSchema,
  assertEmailVerified,
  auth,
  clearRefreshCookie,
  createOneTimeToken,
  createToken,
  describeError,
  emailSchema,
  generateWhatsAppCode,
  genericEmailMessage,
  hashPassword,
  hashToken,
  hashWhatsAppCode,
  isStripeConfigured,
  isWhatsAppConfigured,
  issueTokens,
  lastWhatsAppTestAt,
  passwordSchema,
  pool,
  randomToken,
  readRefreshCookie,
  resetPasswordPath,
  router,
  sendLink,
  sendNotificationWhatsApp,
  sendVerificationEmail,
  setRefreshCookie,
  stripePublishableKey,
  toStoredPhone,
  tx,
  verifyPasswordOrPlaceholder,
  verifyRefreshToken,
  whatsAppCodeMatches,
  whatsAppCodeSecret,
  whatsappTestCooldownMs,
  z,
} from './routeContext';

router.post('/auth/register', async (req, res, next) => {
  try {
    const body = z
      .object({
        email: emailSchema,
        password: passwordSchema,
        fullName: z.string().trim().min(2).max(100),
        phone: z.string().trim().max(30).optional(),
        role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER']).default('CUSTOMER'),
      })
      .parse(req.body);
    const phone = body.phone ? toStoredPhone(body.phone) : null;

    const exists = await pool.query('SELECT 1 FROM users WHERE email=$1', [body.email]);
    if (exists.rowCount) return res.status(409).json({ error: 'Email already registered' });

    const user = await tx(async (client) => {
      const created = (
        await client.query(
          `INSERT INTO users(email, password_hash, full_name, phone, role)
           VALUES($1, $2, $3, $4, $5)
           RETURNING id, email, full_name AS "fullName", phone,
                     role, loyalty_points AS "loyaltyPoints", email_verified_at AS "emailVerifiedAt"`,
          [body.email, await hashPassword(body.password), body.fullName, phone, body.role],
        )
      ).rows[0];
      if (body.role === 'RIDER') {
        await client.query('INSERT INTO rider_profiles(user_id) VALUES($1)', [created.id]);
      }
      return created;
    });

    let message = 'Registration successful. Check your email to verify your account.';
    let verificationEmailSent = true;
    try {
      await sendVerificationEmail(user);
    } catch (emailError) {
      // The account already exists at this point. Failing the request would make the
      // customer's retry hit "Email already registered", so report the email problem instead.
      console.error(JSON.stringify({ level: 'error', event: 'verification_email_failed', userId: user.id, error: describeError(emailError, 'Unknown error') }));
      message = 'Registration successful, but the verification email could not be sent. Use “Resend verification email” to try again.';
      verificationEmailSent = false;
    }
    return res.status(201).json({ user, message, verificationEmailSent });
  } catch (error) {
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/auth/login', async (req, res, next) => {
  try {
    const body = z.object({ email: emailSchema, password: passwordSchema, role: accountRoleSchema.optional() }).parse(req.body);
    const user = (await pool.query('SELECT * FROM users WHERE email=$1', [body.email])).rows[0];

    if (!(await verifyPasswordOrPlaceholder(body.password, user?.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const isAuthorityAdmin = Boolean(user.is_authority_admin || user.role === 'ADMIN');
    const effectiveRole = user.role === 'ADMIN' ? 'CUSTOMER' : user.role;
    const roleMatches = body.role === 'ADMIN'
      ? isAuthorityAdmin
      : !body.role || effectiveRole === body.role;

    if (!roleMatches) {
      const accountLabel = effectiveRole === 'RESTAURANT'
        ? 'Restaurant owner'
        : effectiveRole === 'RIDER'
          ? 'Rider'
          : isAuthorityAdmin
            ? 'Authority administrator'
            : 'Customer';
      return res.status(403).json({ error: `This account is registered as ${accountLabel}. Select ${accountLabel} to continue.` });
    }

    const tokens = issueTokens(user.id);
    await createToken(user.id, 'REFRESH', tokens.refreshToken, 24 * 30);
    setRefreshCookie(res, tokens.refreshToken);
    return res.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        phone: user.phone,
        role: effectiveRole,
        isAuthorityAdmin,
        loyaltyPoints: user.loyalty_points,
        emailVerified: Boolean(user.email_verified_at),
        emailVerifiedAt: user.email_verified_at,
      },
      // The refresh token is only in the cookie. The short-lived access token is kept in memory by the client.
      accessToken: tokens.accessToken,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/resend-verification', async (req, res, next) => {
  try {
    const { email } = z.object({ email: emailSchema }).parse(req.body);
    const user = (
      await pool.query(
        'SELECT id, email FROM users WHERE email=$1 AND email_verified_at IS NULL',
        [email],
      )
    ).rows[0];

    if (user) await sendVerificationEmail(user);
    return res.json({ message: genericEmailMessage });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/verify-email', async (req, res, next) => {
  try {
    const { token } = z.object({ token: z.string().min(20) }).parse(req.body);
    const outcome = await tx(async (client) => {
      const record = (
        await client.query<{
          user_id: string;
          consumed_at: Date | null;
          email_verified_at: Date | null;
          valid: boolean;
        }>(
          `SELECT auth_tokens.user_id, auth_tokens.consumed_at,
                  users.email_verified_at, auth_tokens.expires_at > now() AS "valid"
           FROM auth_tokens
           JOIN users ON users.id = auth_tokens.user_id
           WHERE auth_tokens.token_hash=$1 AND auth_tokens.type='VERIFY_EMAIL'
           FOR UPDATE`,
          [hashToken(token)],
        )
      ).rows[0];

      if (!record || !record.valid) return 'invalid' as const;

      // This makes a duplicate request from a browser retry harmless, without making an
      // unverified or superseded link valid.
      if (record.consumed_at) {
        return record.email_verified_at ? ('already-verified' as const) : ('invalid' as const);
      }

      await client.query(
        'UPDATE users SET email_verified_at=COALESCE(email_verified_at, now()), updated_at=now() WHERE id=$1',
        [record.user_id],
      );
      await client.query(
        "UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND type='VERIFY_EMAIL' AND consumed_at IS NULL",
        [record.user_id],
      );
      return 'verified' as const;
    });

    if (outcome === 'invalid') {
      return res.status(400).json({ error: 'Invalid or expired verification link' });
    }

    return res.json({
      message: outcome === 'already-verified' ? 'Email is already verified.' : 'Email verified successfully.',
    });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/forgot-password', async (req, res, next) => {
  try {
    const { email } = z.object({ email: emailSchema }).parse(req.body);
    const user = (await pool.query('SELECT id, email FROM users WHERE email=$1', [email])).rows[0];

    if (user) {
      const token = randomToken();
      await createOneTimeToken(user.id, 'RESET_PASSWORD', token, 1);
      await sendLink(user.email, 'Reset your Mahbub password', resetPasswordPath(token));
    }

    return res.json({ message: genericEmailMessage });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/reset-password', async (req, res, next) => {
  try {
    const body = z.object({ token: z.string().min(20), password: passwordSchema }).parse(req.body);
    const passwordHash = await hashPassword(body.password);
    const updated = await tx(async (client) => {
      const record = (
        await client.query<{ user_id: string }>(
          `SELECT user_id
           FROM auth_tokens
           WHERE token_hash=$1 AND type='RESET_PASSWORD' AND consumed_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [hashToken(body.token)],
        )
      ).rows[0];

      if (!record) return false;

      await client.query('UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2', [
        passwordHash,
        record.user_id,
      ]);
      await client.query(
        "UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND type='RESET_PASSWORD' AND consumed_at IS NULL",
        [record.user_id],
      );
      // A reset should invalidate all stored refresh sessions for this account.
      await client.query(
        "UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND type='REFRESH' AND consumed_at IS NULL",
        [record.user_id],
      );
      return true;
    });

    if (!updated) return res.status(400).json({ error: 'Invalid or expired reset link' });
    return res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (error) {
    next(error);
  }
});

router.post('/auth/refresh', async (req, res, next) => {
  const refreshToken = readRefreshCookie(req);
  let userId: string;
  try {
    if (!refreshToken || refreshToken.length > 2_000) throw new Error('Missing refresh token');
    userId = verifyRefreshToken(refreshToken);
  } catch {
    clearRefreshCookie(res);
    return res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
  }
  try {
    // Consume the presented token and store its replacement in one transaction. The
    // conditional UPDATE makes each refresh token single-use even when requests race.
    const tokens = await tx(async (client) => {
      const consumed = await client.query(
        `UPDATE auth_tokens SET consumed_at=now()
         WHERE user_id=$1 AND token_hash=$2 AND type='REFRESH' AND consumed_at IS NULL AND expires_at>now()
         RETURNING id`,
        [userId, hashToken(refreshToken)],
      );
      if (consumed.rowCount !== 1) return undefined;
      const issued = issueTokens(userId);
      await client.query(
        "INSERT INTO auth_tokens(user_id, token_hash, type, expires_at) VALUES($1, $2, 'REFRESH', now() + interval '30 days')",
        [userId, hashToken(issued.refreshToken)],
      );
      return issued;
    });
    // No Set-Cookie on a lost race: another tab may already hold the replacement token, and
    // clearing the cookie here would sign that tab out as well.
    if (!tokens) return res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
    setRefreshCookie(res, tokens.refreshToken);
    return res.json({ accessToken: tokens.accessToken });
  } catch (error) {
    next(error);
  }
});

// Revokes this browser's refresh token and removes the cookie. Safe to call without a session.
router.post('/auth/logout', async (req, res, next) => {
  try {
    const refreshToken = readRefreshCookie(req);
    if (refreshToken && refreshToken.length <= 2_000) {
      await pool.query(
        "UPDATE auth_tokens SET consumed_at=now() WHERE token_hash=$1 AND type='REFRESH' AND consumed_at IS NULL",
        [hashToken(refreshToken)],
      );
    }
    clearRefreshCookie(res);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.get('/billing/config', (_req, res) => {
  return res.json({ stripeEnabled: isStripeConfigured(), publishableKey: stripePublishableKey() });
});

router.get('/me', auth, async (req, res, next) => {
  try {
    const user = (
      await pool.query(
        `SELECT id, email, full_name AS "fullName", phone,
                CASE WHEN role='ADMIN' THEN 'CUSTOMER' ELSE role END AS role,
                (is_authority_admin OR role='ADMIN') AS "isAuthorityAdmin",
                loyalty_points AS "loyaltyPoints", email_verified_at AS "emailVerifiedAt",
                email_verified_at IS NOT NULL AS "emailVerified", created_at AS "createdAt"
         FROM users WHERE id=$1`,
        [req.userId],
      )
    ).rows[0];
    return res.json({ user });
  } catch (error) {
    next(error);
  }
});

router.get('/notifications', auth, async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const notifications = await pool.query(
      `SELECT n.id, n.type, n.category, n.title, n.message, n.order_id AS "orderId",
              n.metadata, n.read_at AS "readAt", n.created_at AS "createdAt",
              CASE WHEN n.type='DELIVERED' AND n.order_id IS NOT NULL THEN
                json_build_object(
                  'restaurant', json_build_object(
                    'available', EXISTS(
                      SELECT 1 FROM orders o
                      WHERE o.id=n.order_id AND o.status='DELIVERED' AND o.restaurant_id IS NOT NULL
                    ),
                    'reviewed', EXISTS(
                      SELECT 1 FROM reviews v
                      WHERE v.order_id=n.order_id AND v.user_id=n.user_id AND v.target_type='RESTAURANT'
                    )
                  ),
                  'rider', json_build_object(
                    'available', EXISTS(
                      SELECT 1 FROM orders o
                      WHERE o.id=n.order_id AND o.status='DELIVERED' AND o.rider_user_id IS NOT NULL
                    ),
                    'reviewed', EXISTS(
                      SELECT 1 FROM reviews v
                      WHERE v.order_id=n.order_id AND v.user_id=n.user_id AND v.target_type='RIDER'
                    )
                  )
                )
              ELSE NULL END AS "reviewStatus",
              COALESCE((SELECT json_agg(json_build_object('channel', d.channel, 'status', d.status) ORDER BY d.channel)
                        FROM notification_deliveries d WHERE d.notification_id=n.id), '[]'::json) AS deliveries
       FROM notifications n
       WHERE n.user_id=$1 ORDER BY n.created_at DESC LIMIT $2`,
      [req.userId, limit],
    );
    const unread = await pool.query(
      'SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=$1 AND read_at IS NULL',
      [req.userId],
    );
    return res.json({ notifications: notifications.rows, unreadCount: unread.rows[0].count });
  } catch (error) {
    next(error);
  }
});

router.patch('/notifications/:id/read', auth, async (req, res, next) => {
  try {
    const notificationId = z.uuid().parse(req.params.id);
    const notification = (
      await pool.query(
        `UPDATE notifications SET read_at=COALESCE(read_at, now())
         WHERE id=$1 AND user_id=$2
         RETURNING id, read_at AS "readAt"`,
        [notificationId, req.userId],
      )
    ).rows[0];
    if (!notification) return res.status(404).json({ error: 'Notification not found' });
    return res.json({ notification });
  } catch (error) {
    next(error);
  }
});

router.post('/notifications/read-all', auth, async (req, res, next) => {
  try {
    await pool.query('UPDATE notifications SET read_at=COALESCE(read_at, now()) WHERE user_id=$1 AND read_at IS NULL', [req.userId]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.get('/notification-preferences', auth, async (req, res, next) => {
  try {
    const preferences = (
      await pool.query(
        `INSERT INTO notification_preferences(user_id) VALUES($1)
         ON CONFLICT (user_id) DO UPDATE SET user_id=EXCLUDED.user_id
         RETURNING email_enabled AS "emailEnabled", sms_enabled AS "smsEnabled",
                   push_enabled AS "pushEnabled", realtime_enabled AS "realtimeEnabled",
                   order_updates_enabled AS "orderUpdatesEnabled", promotions_enabled AS "promotionsEnabled",
                   operational_alerts_enabled AS "operationalAlertsEnabled"`,
        [req.userId],
      )
    ).rows[0];
    const user = (await pool.query<{ phone: string | null; phone_verified_at: Date | null }>('SELECT phone, phone_verified_at FROM users WHERE id=$1', [req.userId])).rows[0];
    return res.json({ preferences, phone: user?.phone || null, phoneVerified: Boolean(user?.phone_verified_at), whatsappConfigured: isWhatsAppConfigured() });
  } catch (error) {
    next(error);
  }
});

router.put('/notification-preferences', auth, async (req, res, next) => {
  try {
    const body = z.object({
      emailEnabled: z.boolean(),
      smsEnabled: z.boolean(),
      pushEnabled: z.boolean(),
      realtimeEnabled: z.boolean(),
      orderUpdatesEnabled: z.boolean(),
      promotionsEnabled: z.boolean(),
      operationalAlertsEnabled: z.boolean(),
      phone: z.string().trim().max(30).nullable().optional(),
    }).parse(req.body);
    if (body.smsEnabled) await assertEmailVerified(req.userId!);
    const phone = body.phone === undefined
      ? undefined
      : body.phone
        ? toStoredPhone(body.phone)
        : null;
    // Everything is checked before anything is written, so a rejected request never
    // replaces (and un-verifies) the saved WhatsApp number or half-saves the preferences.
    const saved = await tx(async (client) => {
      const current = (await client.query<{ phone: string | null; phone_verified_at: Date | null }>(
        'SELECT phone, phone_verified_at FROM users WHERE id=$1 FOR UPDATE',
        [req.userId],
      )).rows[0];
      const phoneChanges = phone !== undefined && phone !== (current?.phone ?? null);
      const storedPhone = phone === undefined ? current?.phone ?? null : phone;
      const phoneVerifiedAt = phoneChanges ? null : current?.phone_verified_at ?? null;
      if (body.smsEnabled && !storedPhone) return { error: 'Add a WhatsApp number before enabling WhatsApp alerts.' } as const;
      if (body.smsEnabled && !phoneVerifiedAt) return { error: 'Confirm this WhatsApp number with the code we send before enabling alerts.' } as const;
      if (phoneChanges) {
        await client.query('UPDATE users SET phone=$1, phone_verified_at=NULL, updated_at=now() WHERE id=$2', [storedPhone, req.userId]);
      }
      const preferences = (
        await client.query(
          `INSERT INTO notification_preferences(
             user_id, email_enabled, sms_enabled, push_enabled, realtime_enabled,
             order_updates_enabled, promotions_enabled, operational_alerts_enabled, updated_at
           ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now())
           ON CONFLICT (user_id) DO UPDATE SET
             email_enabled=$2, sms_enabled=$3, push_enabled=$4, realtime_enabled=$5,
             order_updates_enabled=$6, promotions_enabled=$7, operational_alerts_enabled=$8, updated_at=now()
           RETURNING email_enabled AS "emailEnabled", sms_enabled AS "smsEnabled",
                     push_enabled AS "pushEnabled", realtime_enabled AS "realtimeEnabled",
                     order_updates_enabled AS "orderUpdatesEnabled", promotions_enabled AS "promotionsEnabled",
                     operational_alerts_enabled AS "operationalAlertsEnabled"`,
          [req.userId, body.emailEnabled, body.smsEnabled, body.pushEnabled, body.realtimeEnabled, body.orderUpdatesEnabled, body.promotionsEnabled, body.operationalAlertsEnabled],
        )
      ).rows[0];
      return { preferences, phone: storedPhone, phoneVerified: Boolean(phoneVerifiedAt) };
    });
    if ('error' in saved) return res.status(400).json({ error: saved.error });
    return res.json({ ...saved, whatsappConfigured: isWhatsAppConfigured() });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/notification-preferences/whatsapp/code', auth, async (req, res, next) => {
  try {
    await assertEmailVerified(req.userId!);
    const phone = toStoredPhone(z.object({ phone: z.string().trim().min(5).max(30) }).parse(req.body).phone);
    if (!isWhatsAppConfigured()) throw new WhatsAppConfigError();
    const recent = await pool.query(
      `SELECT 1 FROM whatsapp_verification_codes WHERE user_id=$1 AND created_at > now() - interval '60 seconds' LIMIT 1`,
      [req.userId],
    );
    if (recent.rowCount) return res.status(429).json({ error: 'Please wait a minute before requesting another WhatsApp code.' });
    const code = generateWhatsAppCode();
    await pool.query(
      `UPDATE whatsapp_verification_codes SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL`,
      [req.userId],
    );
    await pool.query(
      `INSERT INTO whatsapp_verification_codes(user_id, phone, code_hash, expires_at) VALUES($1,$2,$3, now() + interval '10 minutes')`,
      [req.userId, phone, hashWhatsAppCode(code, whatsAppCodeSecret())],
    );
    await sendNotificationWhatsApp(phone, 'Confirm your WhatsApp number', `Your Mahbub confirmation code is ${code}. It expires in 10 minutes.`);
    return res.json({ phone, expiresInSeconds: 600 });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (error instanceof WhatsAppConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/notification-preferences/whatsapp/confirm', auth, async (req, res, next) => {
  try {
    await assertEmailVerified(req.userId!);
    const body = z.object({ phone: z.string().trim().min(5).max(30), code: z.string().trim().regex(/^\d{6}$/) }).parse(req.body);
    const phone = toStoredPhone(body.phone);
    const challenge = (await pool.query<{ id: string; code_hash: string }>(
      `SELECT id, code_hash FROM whatsapp_verification_codes
       WHERE user_id=$1 AND phone=$2 AND consumed_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1`,
      [req.userId, phone],
    )).rows[0];
    if (!challenge || !whatsAppCodeMatches(body.code, challenge.code_hash, whatsAppCodeSecret())) {
      return res.status(400).json({ error: 'That confirmation code is incorrect or has expired.' });
    }
    await pool.query('UPDATE whatsapp_verification_codes SET consumed_at=now() WHERE id=$1', [challenge.id]);
    await pool.query('UPDATE users SET phone=$2, phone_verified_at=now(), updated_at=now() WHERE id=$1', [req.userId, phone]);
    return res.json({ phone, phoneVerified: true });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});


router.post('/notification-preferences/test-whatsapp', auth, async (req, res, next) => {
  try {
    const now = Date.now();
    const previous = lastWhatsAppTestAt.get(req.userId!);
    if (previous && now - previous < whatsappTestCooldownMs) {
      const seconds = Math.ceil((whatsappTestCooldownMs - (now - previous)) / 1000);
      return res.status(429).json({ error: `Please wait ${seconds} seconds before sending another test message.` });
    }
    await assertEmailVerified(req.userId!);
    const user = (await pool.query<{ phone: string | null; phone_verified_at: Date | null }>('SELECT phone, phone_verified_at FROM users WHERE id=$1', [req.userId])).rows[0];
    if (!user?.phone) return res.status(400).json({ error: 'Save a WhatsApp number first.' });
    if (!user.phone_verified_at) return res.status(400).json({ error: 'Confirm this WhatsApp number with the code we send before sending a test message.' });
    if (!isWhatsAppConfigured()) throw new WhatsAppConfigError();
    lastWhatsAppTestAt.set(req.userId!, now);
    for (const [userId, sentAt] of lastWhatsAppTestAt) if (now - sentAt >= whatsappTestCooldownMs) lastWhatsAppTestAt.delete(userId);
    const result = await sendNotificationWhatsApp(
      user.phone,
      'WhatsApp connected',
      'Mahbub can send order updates to this WhatsApp number from the Vonage sandbox.',
    );
    return res.json({ ok: true, messageId: result.messageId });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (error instanceof WhatsAppConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});
