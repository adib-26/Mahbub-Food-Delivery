import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { type PoolClient } from 'pg';
import { auth, hashPassword, hashToken, issueTokens, randomToken, verifyPassword } from './auth';
import { pool, tx } from './db';
import { geocodeAddress, GeocodeLookupError, reverseGeocode } from './geocode';
import { sendLink, sendNotificationEmail } from './mailer';
import { isWhatsAppConfigured, sendNotificationWhatsApp, toStoredPhone, WhatsAppConfigError, WhatsAppDeliveryError } from './whatsapp';

export const router = Router();

const emailSchema = z.string().trim().email().transform((value) => value.toLowerCase());
const passwordSchema = z.string().min(8).max(72);
const accountRoleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER']);
const genericEmailMessage = 'If an account exists, an email has been sent.';
const restaurantStatusSchema = z.enum(['OPEN', 'BUSY', 'CLOSED']);
const restaurantIdQuerySchema = z.object({ restaurantId: z.string().uuid().optional() });
const restaurantDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const pendingOrderExpiryHours = Math.max(1, Number(process.env.PENDING_ORDER_EXPIRY_HOURS) || 2);
const restaurantImageSchema = z
  .string()
  .max(1_500_000)
  .refine((value) => /^(data:image\/(png|jpeg|webp);base64,|https:\/\/)/.test(value), 'Invalid image URL');
const businessHoursSchema = z.record(
  z.string(),
  z.object({ open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), closed: z.boolean().optional() }),
).superRefine((hours, context) => {
  for (const day of restaurantDays) {
    if (!hours[day]) context.addIssue({ code: z.ZodIssueCode.custom, path: [day], message: `${day} hours are required` });
  }
});
const restaurantProfileSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1_000).optional(),
  phone: z.string().trim().min(5).max(30),
  address: z.string().trim().min(5).max(300),
  city: z.string().trim().min(2).max(100),
  logoUrl: restaurantImageSchema.nullable().optional(),
  bannerUrl: restaurantImageSchema.nullable().optional(),
  businessHours: businessHoursSchema,
  cuisineCategories: z.array(z.string().trim().min(2).max(40)).min(1).max(8),
  deliveryRadiusKm: z.number().min(1).max(50),
  minimumOrderCents: z.number().int().min(0).max(100_000),
  status: restaurantStatusSchema,
});
const menuCategorySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional(),
  isAvailable: z.boolean().default(true),
  displayOrder: z.number().int().min(0).max(10_000).default(0),
});
const selectionGroupSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    minSelections: z.number().int().min(0).max(20).default(0),
    maxSelections: z.number().int().min(1).max(20).default(1),
    isRequired: z.boolean().default(false),
    options: z.array(z.object({ name: z.string().trim().min(1).max(80), priceCents: z.number().int().min(0).max(100_000), isAvailable: z.boolean().default(true) })).min(1).max(30),
  })
  .superRefine((value, context) => {
    if (value.maxSelections < value.minSelections) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Maximum selections must be at least the minimum selections' });
    if (value.isRequired && value.minSelections === 0) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Required groups must require at least one selection' });
  });
const menuDiscountSchema = z
  .object({
    discountType: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']),
    value: z.number().int().positive().max(100_000),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime().nullable().optional(),
    isActive: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (value.discountType === 'PERCENTAGE' && value.value > 100) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Percentage discounts cannot exceed 100%' });
    if (value.endsAt && new Date(value.endsAt) <= new Date(value.startsAt)) context.addIssue({ code: z.ZodIssueCode.custom, message: 'Discount end must be after its start' });
  });
const menuItemSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1_000).optional(),
  imageUrl: restaurantImageSchema.nullable().optional(),
  basePriceCents: z.number().int().min(0).max(1_000_000),
  preparationTimeMinutes: z.number().int().min(1).max(240),
  isAvailable: z.boolean().default(true),
  displayOrder: z.number().int().min(0).max(10_000).default(0),
  variations: z.array(selectionGroupSchema).max(10).default([]),
  addOnGroups: z.array(selectionGroupSchema).max(10).default([]),
  discount: menuDiscountSchema.nullable().optional(),
});
type MenuItemInput = z.infer<typeof menuItemSchema>;
const checkoutSchema = z.object({
  items: z.array(z.object({
    menuItemId: z.string().uuid(),
    quantity: z.number().int().min(1).max(50),
    variationOptionIds: z.array(z.string().uuid()).max(30).default([]),
    addOnIds: z.array(z.string().uuid()).max(30).default([]),
  })).min(1).max(30),
  couponCode: z.string().trim().toUpperCase().max(40).optional(),
  addressId: z.string().uuid(),
});
const restaurantOrderActionSchema = z.object({
  action: z.enum(['ACCEPT', 'REJECT', 'PREPARE', 'READY']),
  note: z.string().trim().max(300).optional(),
});
type CheckoutLine = z.infer<typeof checkoutSchema>['items'][number];
class OrderValidationError extends Error {}

const loyaltyPointsPerReward = 60;
const loyaltyRewardValueCents = 200;
type LoyaltyRewardCoupon = {
  code: string;
  thresholdPoints: number;
  valueCents: number;
  issuedAt: Date;
};

async function ensureLoyaltyRewardCoupons(client: PoolClient, userId: string) {
  const rewards = await client.query<LoyaltyRewardCoupon>(
    `INSERT INTO loyalty_reward_coupons(user_id, code, threshold_points, value_cents)
     SELECT u.id,
            'LOYALTY-' || UPPER(MD5(u.id::text || ':' || milestone.threshold_points::text)),
            milestone.threshold_points,
            $2
     FROM users u
     CROSS JOIN LATERAL generate_series($1, (u.loyalty_points / $1) * $1, $1) AS milestone(threshold_points)
     WHERE u.id=$3
     ON CONFLICT (user_id, threshold_points) DO NOTHING
     RETURNING code, threshold_points AS "thresholdPoints", value_cents AS "valueCents", issued_at AS "issuedAt"`,
    [loyaltyPointsPerReward, loyaltyRewardValueCents, userId],
  );
  return rewards.rows;
}

async function ownedRestaurantId(userId: string, requestedRestaurantId?: string) {
  if (requestedRestaurantId) {
    return (await pool.query<{ id: string }>('SELECT id FROM restaurants WHERE id=$1 AND owner_user_id=$2', [requestedRestaurantId, userId])).rows[0]?.id;
  }
  return (await pool.query<{ id: string }>('SELECT id FROM restaurants WHERE owner_user_id=$1 ORDER BY created_at', [userId])).rows[0]?.id;
}

async function isRider(userId: string) {
  return Boolean((await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='RIDER'", [userId])).rowCount);
}

async function addOrderStatusEvent(client: PoolClient, orderId: string, status: string, actorUserId?: string, note?: string) {
  await client.query(
    'INSERT INTO order_status_events(order_id, status, actor_user_id, note) VALUES($1,$2,$3,$4)',
    [orderId, status, actorUserId || null, note || null],
  );
}

export async function expireStalePendingOrders() {
  const result = await tx(async (client) => {
    const notificationIds: string[] = [];
    const expired = await client.query<{ id: string }>(
      `UPDATE orders
       SET status='CANCELLED', updated_at=now()
       WHERE status='PENDING'
         AND created_at <= now() - ($1::numeric * interval '1 hour')
       RETURNING id`,
      [pendingOrderExpiryHours],
    );
    for (const order of expired.rows) {
      await addOrderStatusEvent(
        client,
        order.id,
        'CANCELLED',
        undefined,
        `Automatically cancelled because the restaurant did not respond within ${pendingOrderExpiryHours} hour${pendingOrderExpiryHours === 1 ? '' : 's'}.`,
      );
      const notificationId = await queueOrderNotification(client, order.id, 'ORDER_CANCELLED');
      if (notificationId) notificationIds.push(notificationId);
    }
    return { count: expired.rowCount || 0, notificationIds };
  });
  for (const notificationId of result.notificationIds) void dispatchNotification(notificationId);
  return result.count;
}

type NotificationType = 'ORDER_PLACED' | 'ORDER_ACCEPTED' | 'RIDER_ASSIGNED' | 'DELIVERED' | 'ORDER_CANCELLED' | 'PROMOTION';
type NotificationCategory = 'ORDER_UPDATE' | 'PROMOTION' | 'OPERATIONAL';

const notificationCategoryFor: Record<NotificationType, NotificationCategory> = {
  ORDER_PLACED: 'ORDER_UPDATE',
  ORDER_ACCEPTED: 'ORDER_UPDATE',
  RIDER_ASSIGNED: 'ORDER_UPDATE',
  DELIVERED: 'ORDER_UPDATE',
  ORDER_CANCELLED: 'ORDER_UPDATE',
  PROMOTION: 'PROMOTION',
};

async function queueUserNotification(
  client: PoolClient,
  input: { userId: string; type: NotificationType; title: string; message: string; orderId?: string; metadata?: Record<string, unknown> },
) {
  const category = notificationCategoryFor[input.type];
  const notification = (
    await client.query<{ id: string }>(
      `INSERT INTO notifications(user_id, type, category, title, message, order_id, metadata)
       VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [input.userId, input.type, category, input.title, input.message, input.orderId || null, JSON.stringify(input.metadata || {})],
    )
  ).rows[0];
  await client.query(
    `INSERT INTO notification_preferences(user_id) VALUES($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id=EXCLUDED.user_id`,
    [input.userId],
  );
  const preferences = (await client.query<{
    email_enabled: boolean;
    sms_enabled: boolean;
    phone: string | null;
    push_enabled: boolean;
    realtime_enabled: boolean;
    order_updates_enabled: boolean;
    promotions_enabled: boolean;
    operational_alerts_enabled: boolean;
  }>(
    `SELECT p.email_enabled, p.sms_enabled, u.phone, p.push_enabled, p.realtime_enabled,
            p.order_updates_enabled, p.promotions_enabled, p.operational_alerts_enabled
     FROM notification_preferences p JOIN users u ON u.id=p.user_id
     WHERE p.user_id=$1`,
    [input.userId],
  )).rows[0];
  const categoryEnabled = category === 'ORDER_UPDATE'
    ? preferences.order_updates_enabled
    : category === 'PROMOTION'
      ? preferences.promotions_enabled
      : preferences.operational_alerts_enabled;
  const channels: Array<{ name: 'EMAIL' | 'SMS' | 'PUSH' | 'REALTIME'; enabled: boolean; status: 'QUEUED' | 'DELIVERED' | 'SKIPPED' }> = [
    { name: 'EMAIL', enabled: categoryEnabled && preferences.email_enabled, status: 'QUEUED' },
    { name: 'SMS', enabled: categoryEnabled && preferences.sms_enabled && Boolean(preferences.phone), status: 'QUEUED' },
    { name: 'PUSH', enabled: categoryEnabled && preferences.push_enabled, status: 'QUEUED' },
    { name: 'REALTIME', enabled: categoryEnabled && preferences.realtime_enabled, status: 'DELIVERED' },
  ];
  for (const channel of channels) {
    await client.query(
      `INSERT INTO notification_deliveries(notification_id, channel, status, delivered_at)
       VALUES($1,$2,$3,CASE WHEN $3='DELIVERED' THEN now() ELSE NULL END)`,
      [notification.id, channel.name, channel.enabled ? channel.status : 'SKIPPED'],
    );
  }
  return notification.id;
}

async function dispatchNotificationEmail(notificationId: string) {
  const record = (
    await pool.query<{ email: string; title: string; message: string }>(
      `SELECT u.email, n.title, n.message
       FROM notifications n JOIN users u ON u.id=n.user_id
       JOIN notification_deliveries d ON d.notification_id=n.id
       WHERE n.id=$1 AND d.channel='EMAIL' AND d.status='QUEUED'`,
      [notificationId],
    )
  ).rows[0];
  if (!record) return;
  try {
    await sendNotificationEmail(record.email, record.title, record.message);
    await pool.query(
      `UPDATE notification_deliveries SET status='SENT', delivered_at=now()
       WHERE notification_id=$1 AND channel='EMAIL' AND status='QUEUED'`,
      [notificationId],
    );
  } catch (error) {
    console.error('Notification email delivery failed', error);
    await pool.query(
      `UPDATE notification_deliveries SET status='FAILED', error_message=$2
       WHERE notification_id=$1 AND channel='EMAIL' AND status='QUEUED'`,
      [notificationId, error instanceof Error ? error.message : 'Email delivery failed'],
    );
  }
}

async function dispatchNotificationSms(notificationId: string) {
  const record = (
    await pool.query<{ phone: string; title: string; message: string }>(
      `SELECT u.phone, n.title, n.message
       FROM notifications n JOIN users u ON u.id=n.user_id
       JOIN notification_deliveries d ON d.notification_id=n.id
       WHERE n.id=$1 AND d.channel='SMS' AND d.status='QUEUED' AND u.phone IS NOT NULL`,
      [notificationId],
    )
  ).rows[0];
  if (!record) return;
  try {
    const result = await sendNotificationWhatsApp(record.phone, record.title, record.message);
    await pool.query(
      `UPDATE notification_deliveries
       SET status='SENT', provider_message_id=$2, delivered_at=now()
       WHERE notification_id=$1 AND channel='SMS' AND status='QUEUED'`,
      [notificationId, result.messageId],
    );
  } catch (error) {
    console.error('Notification WhatsApp delivery failed', error);
    await pool.query(
      `UPDATE notification_deliveries SET status='FAILED', error_message=$2
       WHERE notification_id=$1 AND channel='SMS' AND status='QUEUED'`,
      [notificationId, error instanceof Error ? error.message : 'WhatsApp delivery failed'],
    );
  }
}

async function dispatchNotification(notificationId: string) {
  await Promise.allSettled([
    dispatchNotificationEmail(notificationId),
    dispatchNotificationSms(notificationId),
  ]);
}

async function queueOrderNotification(client: PoolClient, orderId: string, type: NotificationType, actorUserId?: string, cancellationReason?: string) {
  const order = (
    await client.query<{ user_id: string; restaurant_name: string; actor_name: string | null }>(
      `SELECT o.user_id, COALESCE(r.name, 'Your restaurant') AS restaurant_name,
              actor.full_name AS actor_name
       FROM orders o
       LEFT JOIN restaurants r ON r.id=o.restaurant_id
       LEFT JOIN users actor ON actor.id=$2
       WHERE o.id=$1`,
      [orderId, actorUserId || null],
    )
  ).rows[0];
  if (!order) return undefined;
  const copy: Record<NotificationType, { title: string; message: string }> = {
    ORDER_PLACED: { title: 'Order placed', message: `Your order from ${order.restaurant_name} is in the queue. We’ll keep you posted.` },
    ORDER_ACCEPTED: { title: 'Order accepted', message: `${order.restaurant_name} accepted your order and the kitchen is getting started.` },
    RIDER_ASSIGNED: { title: 'Rider assigned', message: `${order.actor_name || 'A rider'} is on the way with your order from ${order.restaurant_name}.` },
    DELIVERED: { title: 'Order delivered', message: `Your order from ${order.restaurant_name} was delivered. Enjoy your meal!` },
    ORDER_CANCELLED: {
      title: 'Order cancelled',
      message: cancellationReason
        ? `Your order from ${order.restaurant_name} was cancelled. ${cancellationReason}`
        : `Your order from ${order.restaurant_name} was cancelled. Please try another restaurant.`,
    },
    PROMOTION: { title: 'New promotion for you', message: 'A fresh Mahbub offer is waiting for your next meal.' },
  };
  return queueUserNotification(client, { userId: order.user_id, type, orderId, title: copy[type].title, message: copy[type].message });
}

type StoredMenuDiscount = {
  discount_type: 'PERCENTAGE' | 'FIXED_AMOUNT';
  value: number;
  starts_at: Date;
  ends_at: Date | null;
  is_active: boolean;
};

function shouldNotifyPromotion(previous: StoredMenuDiscount | undefined, next: MenuItemInput['discount']) {
  if (!next?.isActive || (next.endsAt && new Date(next.endsAt) <= new Date())) return false;
  if (!previous) return true;
  return previous.discount_type !== next.discountType
    || Number(previous.value) !== next.value
    || previous.is_active !== next.isActive
    || previous.starts_at.getTime() !== new Date(next.startsAt).getTime()
    || (previous.ends_at?.getTime() ?? null) !== (next.endsAt ? new Date(next.endsAt).getTime() : null);
}

async function queueRestaurantPromotionNotifications(
  client: PoolClient,
  input: { restaurantId: string; menuItemId: string; itemName: string; discount: NonNullable<MenuItemInput['discount']> },
) {
  const restaurant = (
    await client.query<{ name: string }>('SELECT name FROM restaurants WHERE id=$1', [input.restaurantId])
  ).rows[0];
  if (!restaurant) return [];
  const recipients = await client.query<{ id: string }>("SELECT id FROM users WHERE role='CUSTOMER' ORDER BY created_at");
  const offer = input.discount.discountType === 'PERCENTAGE'
    ? `${input.discount.value}% off ${input.itemName}`
    : `RM ${(input.discount.value / 100).toFixed(2)} off ${input.itemName}`;
  const startsSoon = new Date(input.discount.startsAt) > new Date();
  const title = `New offer at ${restaurant.name}`;
  const message = startsSoon
    ? `${restaurant.name} has a new offer: ${offer}. It starts soon.`
    : `${restaurant.name} has a new offer: ${offer}.`;
  const notificationIds: string[] = [];
  for (const recipient of recipients.rows) {
    const notificationId = await queueUserNotification(client, {
      userId: recipient.id,
      type: 'PROMOTION',
      title,
      message,
      metadata: {
        restaurantId: input.restaurantId,
        menuItemId: input.menuItemId,
        discountType: input.discount.discountType,
        discountValue: input.discount.value,
        startsAt: input.discount.startsAt,
        endsAt: input.discount.endsAt || null,
      },
    });
    notificationIds.push(notificationId);
  }
  return notificationIds;
}

async function writeMenuItemConfiguration(client: PoolClient, menuItemId: string, body: MenuItemInput) {
  for (const [variationIndex, variation] of body.variations.entries()) {
    const group = (
      await client.query<{ id: string }>(
        `INSERT INTO menu_item_variations(menu_item_id, name, min_selections, max_selections, is_required, display_order)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [menuItemId, variation.name, variation.minSelections, variation.maxSelections, variation.isRequired, variationIndex],
      )
    ).rows[0];
    for (const [optionIndex, option] of variation.options.entries()) {
      await client.query(
        `INSERT INTO menu_item_variation_options(variation_id, name, price_delta_cents, is_available, display_order)
         VALUES($1,$2,$3,$4,$5)`,
        [group.id, option.name, option.priceCents, option.isAvailable, optionIndex],
      );
    }
  }
  for (const [groupIndex, addOnGroup] of body.addOnGroups.entries()) {
    const group = (
      await client.query<{ id: string }>(
        `INSERT INTO menu_item_add_on_groups(menu_item_id, name, min_selections, max_selections, is_required, display_order)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [menuItemId, addOnGroup.name, addOnGroup.minSelections, addOnGroup.maxSelections, addOnGroup.isRequired, groupIndex],
      )
    ).rows[0];
    for (const [optionIndex, option] of addOnGroup.options.entries()) {
      await client.query(
        `INSERT INTO menu_item_add_ons(add_on_group_id, name, price_cents, is_available, display_order)
         VALUES($1,$2,$3,$4,$5)`,
        [group.id, option.name, option.priceCents, option.isAvailable, optionIndex],
      );
    }
  }
  if (body.discount) {
    await client.query(
      `INSERT INTO menu_item_discounts(menu_item_id, discount_type, value, starts_at, ends_at, is_active)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [menuItemId, body.discount.discountType, body.discount.value, body.discount.startsAt, body.discount.endsAt || null, body.discount.isActive],
    );
  }
}

function effectiveBasePrice(basePriceCents: number, discount: { discount_type: string | null; value: number | null; starts_at: Date | null; ends_at: Date | null; is_active: boolean | null }) {
  if (!discount.is_active || !discount.discount_type || !discount.value || !discount.starts_at || discount.starts_at > new Date() || (discount.ends_at && discount.ends_at <= new Date())) return basePriceCents;
  return discount.discount_type === 'PERCENTAGE'
    ? Math.max(0, Math.round(basePriceCents * (1 - discount.value / 100)))
    : Math.max(0, basePriceCents - discount.value);
}

type AuthTokenType = 'VERIFY_EMAIL' | 'RESET_PASSWORD' | 'REFRESH';
type OneTimeTokenType = Exclude<AuthTokenType, 'REFRESH'>;

async function createToken(userId: string, type: AuthTokenType, rawToken: string, hours: number) {
  await pool.query(
    "INSERT INTO auth_tokens(user_id, token_hash, type, expires_at) VALUES($1, $2, $3, now() + ($4 * interval '1 hour'))",
    [userId, hashToken(rawToken), type, hours],
  );
}

/** Only the most recently issued verification/reset link should work. */
async function createOneTimeToken(userId: string, type: OneTimeTokenType, rawToken: string, hours: number) {
  await tx(async (client) => {
    await client.query(
      'UPDATE auth_tokens SET consumed_at=now() WHERE user_id=$1 AND type=$2 AND consumed_at IS NULL',
      [userId, type],
    );
    await client.query(
      "INSERT INTO auth_tokens(user_id, token_hash, type, expires_at) VALUES($1, $2, $3, now() + ($4 * interval '1 hour'))",
      [userId, hashToken(rawToken), type, hours],
    );
  });
}

function verificationPath(token: string) {
  return `/verify-email?token=${encodeURIComponent(token)}`;
}

function resetPasswordPath(token: string) {
  return `/reset-password?token=${encodeURIComponent(token)}`;
}

async function sendVerificationEmail(user: { id: string; email: string }) {
  const token = randomToken();
  await createOneTimeToken(user.id, 'VERIFY_EMAIL', token, 24);
  await sendLink(user.email, 'Verify your Mahbub email', verificationPath(token));
}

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

    const user = (
      await pool.query(
        `INSERT INTO users(email, password_hash, full_name, phone, role)
         VALUES($1, $2, $3, $4, $5)
         RETURNING id, email, full_name AS "fullName", phone,
                   role, loyalty_points AS "loyaltyPoints", email_verified_at AS "emailVerifiedAt"`,
        [body.email, await hashPassword(body.password), body.fullName, phone, body.role],
      )
    ).rows[0];

    await sendVerificationEmail(user);
    return res.status(201).json({
      user,
      message: 'Registration successful. Check your email to verify your account.',
    });
  } catch (error) {
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/auth/login', async (req, res, next) => {
  try {
    const body = z.object({ email: emailSchema, password: passwordSchema, role: accountRoleSchema.optional() }).parse(req.body);
    const user = (await pool.query('SELECT * FROM users WHERE email=$1', [body.email])).rows[0];

    if (!user || !(await verifyPassword(body.password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (body.role && user.role !== body.role) {
      const accountLabel = user.role === 'RESTAURANT' ? 'Restaurant owner' : user.role === 'RIDER' ? 'Rider' : 'Customer';
      return res.status(403).json({ error: `This account is registered as ${accountLabel}. Select ${accountLabel} to continue.` });
    }

    const tokens = issueTokens(user.id);
    await createToken(user.id, 'REFRESH', tokens.refreshToken, 24 * 30);
    return res.json({
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        phone: user.phone,
        role: user.role,
        loyaltyPoints: user.loyalty_points,
        emailVerified: Boolean(user.email_verified_at),
        emailVerifiedAt: user.email_verified_at,
      },
      ...tokens,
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

router.post('/auth/refresh', async (req, res) => {
  try {
    const { refreshToken } = z.object({ refreshToken: z.string() }).parse(req.body);
    const payload = jwt.verify(
      refreshToken,
      process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    ) as jwt.JwtPayload;
    const valid = await pool.query(
      "SELECT id FROM auth_tokens WHERE user_id=$1 AND token_hash=$2 AND type='REFRESH' AND consumed_at IS NULL AND expires_at>now()",
      [payload.sub, hashToken(refreshToken)],
    );

    if (!valid.rowCount) return res.status(401).json({ error: 'Invalid refresh token' });

    await pool.query('UPDATE auth_tokens SET consumed_at=now() WHERE token_hash=$1', [
      hashToken(refreshToken),
    ]);
    const tokens = issueTokens(String(payload.sub));
    await createToken(String(payload.sub), 'REFRESH', tokens.refreshToken, 24 * 30);
    return res.json(tokens);
  } catch {
    return res.status(401).json({ error: 'Invalid refresh token' });
  }
});

router.get('/me', auth, async (req, res, next) => {
  try {
    const user = (
      await pool.query(
        `SELECT id, email, full_name AS "fullName", phone,
                role, loyalty_points AS "loyaltyPoints", email_verified_at AS "emailVerifiedAt",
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
    const notificationId = z.string().uuid().parse(req.params.id);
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
    const user = (await pool.query('SELECT phone FROM users WHERE id=$1', [req.userId])).rows[0];
    return res.json({ preferences, phone: user?.phone || null, whatsappConfigured: isWhatsAppConfigured() });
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
    const phone = body.phone === undefined
      ? undefined
      : body.phone
        ? toStoredPhone(body.phone)
        : null;
    if (body.smsEnabled && phone === null) {
      return res.status(400).json({ error: 'Add a WhatsApp number before enabling WhatsApp alerts.' });
    }
    if (phone !== undefined) {
      await pool.query('UPDATE users SET phone=$1, updated_at=now() WHERE id=$2', [phone, req.userId]);
    }
    const storedPhone = phone !== undefined
      ? phone
      : ((await pool.query('SELECT phone FROM users WHERE id=$1', [req.userId])).rows[0]?.phone as string | null);
    if (body.smsEnabled && !storedPhone) {
      return res.status(400).json({ error: 'Add a WhatsApp number before enabling WhatsApp alerts.' });
    }
    const preferences = (
      await pool.query(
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
    return res.json({ preferences, phone: storedPhone || null, whatsappConfigured: isWhatsAppConfigured() });
  } catch (error) {
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/notification-preferences/test-whatsapp', auth, async (req, res, next) => {
  try {
    const user = (await pool.query('SELECT phone FROM users WHERE id=$1', [req.userId])).rows[0];
    if (!user?.phone) return res.status(400).json({ error: 'Save a WhatsApp number first.' });
    const result = await sendNotificationWhatsApp(
      user.phone,
      'WhatsApp connected',
      'Mahbub can send order updates to this WhatsApp number from the Vonage sandbox.',
    );
    return res.json({ ok: true, messageId: result.messageId });
  } catch (error) {
    if (error instanceof WhatsAppConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/webhooks/vonage/inbound', (req, res) => {
  const from = typeof req.body?.from === 'string' ? req.body.from : 'unknown';
  const text = typeof req.body?.text === 'string' ? req.body.text : req.body?.message_type || 'inbound';
  console.info(`Vonage WhatsApp inbound from ${from}: ${text}`);
  return res.status(200).json({ ok: true });
});

router.post('/webhooks/vonage/status', (req, res) => {
  const uuid = req.body?.message_uuid || req.body?.messageId || 'unknown';
  const status = req.body?.status || 'unknown';
  console.info(`Vonage WhatsApp status ${uuid}: ${status}`);
  return res.status(200).json({ ok: true });
});

router.get('/owner/restaurants', auth, async (req, res, next) => {
  try {
    const restaurants = await pool.query(
      `SELECT r.id, r.name, r.description, r.city, r.logo_url AS "logoUrl", r.banner_url AS "bannerUrl",
              r.cuisine_categories AS "cuisineCategories", r.status,
              COUNT(i.id)::int AS "menuItemCount"
       FROM restaurants r
       LEFT JOIN menu_items i ON i.restaurant_id=r.id
       WHERE r.owner_user_id=$1
       GROUP BY r.id
       ORDER BY r.created_at`,
      [req.userId],
    );
    const availableRestaurants = await pool.query(
      `SELECT r.id, r.name, r.description, r.city, r.logo_url AS "logoUrl", r.banner_url AS "bannerUrl",
              r.cuisine_categories AS "cuisineCategories", r.status,
              COUNT(i.id)::int AS "menuItemCount"
       FROM restaurants r
       LEFT JOIN menu_items i ON i.restaurant_id=r.id
       WHERE r.owner_user_id IS NULL
       GROUP BY r.id
       ORDER BY r.name`,
    );
    return res.json({ restaurants: restaurants.rows, availableRestaurants: availableRestaurants.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const { restaurantId } = restaurantIdQuerySchema.parse(req.query);
    const restaurant = (
      await pool.query(
        `SELECT id, name, description, phone, address, city,
                logo_url AS "logoUrl", banner_url AS "bannerUrl", business_hours AS "businessHours",
                cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
                minimum_order_cents AS "minimumOrderCents", status, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM restaurants WHERE owner_user_id=$1 AND ($2::uuid IS NULL OR id=$2)`,
        [req.userId, restaurantId || null],
      )
    ).rows[0];
    return res.json({ restaurant: restaurant || null });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const body = restaurantProfileSchema.parse(req.body);
    const restaurant = await tx(async (client) => {
      await client.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
      return (
        await client.query(
          `INSERT INTO restaurants(owner_user_id, name, description, phone, address, city, logo_url, banner_url, business_hours, cuisine_categories, cuisine, delivery_radius_km, minimum_order_cents, status)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
                     business_hours AS "businessHours", cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
                     minimum_order_cents AS "minimumOrderCents", status, created_at AS "createdAt", updated_at AS "updatedAt"`,
          [req.userId, body.name, body.description || null, body.phone, body.address, body.city, body.logoUrl || null, body.bannerUrl || null, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status],
        )
      ).rows[0];
    });
    return res.status(201).json({ restaurant });
  } catch (error) {
    next(error);
  }
});

router.put('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const { restaurantId } = restaurantIdQuerySchema.parse(req.query);
    const body = restaurantProfileSchema.parse(req.body);
    const restaurant = (
      await pool.query(
        `UPDATE restaurants
         SET name=$2, description=$3, phone=$4, address=$5, city=$6, logo_url=$7, banner_url=$8,
             business_hours=$9, cuisine_categories=$10, cuisine=$11, delivery_radius_km=$12,
             minimum_order_cents=$13, status=$14, updated_at=now()
         WHERE owner_user_id=$1 AND ($15::uuid IS NULL OR id=$15)
         RETURNING id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
                   business_hours AS "businessHours", cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
                   minimum_order_cents AS "minimumOrderCents", status, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [req.userId, body.name, body.description || null, body.phone, body.address, body.city, body.logoUrl || null, body.bannerUrl || null, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status, restaurantId || null],
      )
    ).rows[0];
    if (!restaurant) return res.status(404).json({ error: 'Restaurant profile not found' });
    return res.json({ restaurant });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/restaurant/:id/claim', auth, async (req, res, next) => {
  try {
    const restaurantId = z.string().uuid().parse(req.params.id);
    const restaurant = (
      await pool.query(
        `UPDATE restaurants
         SET owner_user_id=$2, updated_at=now()
         WHERE id=$1 AND owner_user_id IS NULL
         RETURNING id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
                   business_hours AS "businessHours", cuisine_categories AS "cuisineCategories",
                   delivery_radius_km::float AS "deliveryRadiusKm", minimum_order_cents AS "minimumOrderCents",
                   status, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [restaurantId, req.userId],
      )
    ).rows[0];
    if (!restaurant) return res.status(409).json({ error: 'This restaurant is already managed or no longer available.' });
    await pool.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
    return res.json({ restaurant });
  } catch (error) {
    next(error);
  }
});

router.get('/owner/menu', auth, async (req, res, next) => {
  try {
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Create your restaurant profile before managing a menu' });
    const [categoryResult, itemResult, variationResult, variationOptionResult, addOnGroupResult, addOnResult, discountResult] = await Promise.all([
      pool.query(`SELECT id, name, description, display_order AS "displayOrder", is_available AS "isAvailable" FROM menu_categories WHERE restaurant_id=$1 ORDER BY display_order, created_at`, [restaurantId]),
      pool.query(`SELECT id, category_id AS "categoryId", name, description, image_url AS "imageUrl", base_price_cents AS "basePriceCents", preparation_time_minutes AS "preparationTimeMinutes", is_available AS "isAvailable", display_order AS "displayOrder" FROM menu_items WHERE restaurant_id=$1 ORDER BY display_order, created_at`, [restaurantId]),
      pool.query(`SELECT v.id, v.menu_item_id AS "menuItemId", v.name, v.min_selections AS "minSelections", v.max_selections AS "maxSelections", v.is_required AS "isRequired", v.display_order AS "displayOrder" FROM menu_item_variations v JOIN menu_items i ON i.id=v.menu_item_id WHERE i.restaurant_id=$1 ORDER BY v.display_order`, [restaurantId]),
      pool.query(`SELECT o.id, o.variation_id AS "variationId", o.name, o.price_delta_cents AS "priceCents", o.is_available AS "isAvailable", o.display_order AS "displayOrder" FROM menu_item_variation_options o JOIN menu_item_variations v ON v.id=o.variation_id JOIN menu_items i ON i.id=v.menu_item_id WHERE i.restaurant_id=$1 ORDER BY o.display_order`, [restaurantId]),
      pool.query(`SELECT g.id, g.menu_item_id AS "menuItemId", g.name, g.min_selections AS "minSelections", g.max_selections AS "maxSelections", g.is_required AS "isRequired", g.display_order AS "displayOrder" FROM menu_item_add_on_groups g JOIN menu_items i ON i.id=g.menu_item_id WHERE i.restaurant_id=$1 ORDER BY g.display_order`, [restaurantId]),
      pool.query(`SELECT a.id, a.add_on_group_id AS "addOnGroupId", a.name, a.price_cents AS "priceCents", a.is_available AS "isAvailable", a.display_order AS "displayOrder" FROM menu_item_add_ons a JOIN menu_item_add_on_groups g ON g.id=a.add_on_group_id JOIN menu_items i ON i.id=g.menu_item_id WHERE i.restaurant_id=$1 ORDER BY a.display_order`, [restaurantId]),
      pool.query(`SELECT d.menu_item_id AS "menuItemId", d.discount_type AS "discountType", d.value, d.starts_at AS "startsAt", d.ends_at AS "endsAt", d.is_active AS "isActive" FROM menu_item_discounts d JOIN menu_items i ON i.id=d.menu_item_id WHERE i.restaurant_id=$1`, [restaurantId]),
    ]);
    const items = itemResult.rows.map((item) => ({
      ...item,
      variations: variationResult.rows.filter((variation) => variation.menuItemId === item.id).map((variation) => ({
        ...variation,
        options: variationOptionResult.rows.filter((option) => option.variationId === variation.id),
      })),
      addOnGroups: addOnGroupResult.rows.filter((group) => group.menuItemId === item.id).map((group) => ({
        ...group,
        options: addOnResult.rows.filter((option) => option.addOnGroupId === group.id),
      })),
      discount: discountResult.rows.find((discount) => discount.menuItemId === item.id) || null,
    }));
    return res.json({ categories: categoryResult.rows.map((category) => ({ ...category, items: items.filter((item) => item.categoryId === category.id) })) });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/menu/categories', auth, async (req, res, next) => {
  try {
    const body = menuCategorySchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const category = (
      await pool.query(
        `INSERT INTO menu_categories(restaurant_id, name, description, is_available, display_order)
         VALUES($1,$2,$3,$4,$5)
         RETURNING id, name, description, display_order AS "displayOrder", is_available AS "isAvailable"`,
        [restaurantId, body.name, body.description || null, body.isAvailable, body.displayOrder],
      )
    ).rows[0];
    return res.status(201).json({ category });
  } catch (error) {
    next(error);
  }
});

router.put('/owner/menu/categories/:id', auth, async (req, res, next) => {
  try {
    const body = menuCategorySchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const category = (
      await pool.query(
        `UPDATE menu_categories SET name=$3, description=$4, is_available=$5, display_order=$6, updated_at=now()
         WHERE id=$1 AND restaurant_id=$2
         RETURNING id, name, description, display_order AS "displayOrder", is_available AS "isAvailable"`,
        [req.params.id, restaurantId, body.name, body.description || null, body.isAvailable, body.displayOrder],
      )
    ).rows[0];
    if (!category) return res.status(404).json({ error: 'Menu category not found' });
    return res.json({ category });
  } catch (error) {
    next(error);
  }
});

router.delete('/owner/menu/categories/:id', auth, async (req, res, next) => {
  try {
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const category = (await pool.query('SELECT id FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [req.params.id, restaurantId])).rows[0];
    if (!category) return res.status(404).json({ error: 'Menu category not found' });
    const itemCount = await pool.query('SELECT 1 FROM menu_items WHERE category_id=$1 LIMIT 1', [req.params.id]);
    if (itemCount.rowCount) return res.status(409).json({ error: 'Move or delete the category’s menu items first' });
    await pool.query('DELETE FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [req.params.id, restaurantId]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.post('/owner/menu/items', auth, async (req, res, next) => {
  try {
    const body = menuItemSchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const item = await tx(async (client) => {
      const category = await client.query('SELECT id FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [body.categoryId, restaurantId]);
      if (!category.rowCount) return undefined;
      const created = (
        await client.query<{ id: string }>(
          `INSERT INTO menu_items(restaurant_id, category_id, name, description, image_url, base_price_cents, preparation_time_minutes, is_available, display_order)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [restaurantId, body.categoryId, body.name, body.description || null, body.imageUrl || null, body.basePriceCents, body.preparationTimeMinutes, body.isAvailable, body.displayOrder],
        )
      ).rows[0];
      await writeMenuItemConfiguration(client, created.id, body);
      const promotionNotificationIds = shouldNotifyPromotion(undefined, body.discount)
        ? await queueRestaurantPromotionNotifications(client, { restaurantId, menuItemId: created.id, itemName: body.name, discount: body.discount! })
        : [];
      return { item: created, promotionNotificationIds };
    });
    if (!item) return res.status(400).json({ error: 'Choose a category from your restaurant menu' });
    for (const notificationId of item.promotionNotificationIds) void dispatchNotification(notificationId);
    return res.status(201).json({ item: item.item, promotionRecipientCount: item.promotionNotificationIds.length });
  } catch (error) {
    next(error);
  }
});

router.put('/owner/menu/items/:id', auth, async (req, res, next) => {
  try {
    const body = menuItemSchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const item = await tx(async (client) => {
      const category = await client.query('SELECT id FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [body.categoryId, restaurantId]);
      if (!category.rowCount) return undefined;
      const updated = (
        await client.query<{ id: string }>(
          `UPDATE menu_items SET category_id=$3, name=$4, description=$5, image_url=$6, base_price_cents=$7,
             preparation_time_minutes=$8, is_available=$9, display_order=$10, updated_at=now()
           WHERE id=$1 AND restaurant_id=$2 RETURNING id`,
          [req.params.id, restaurantId, body.categoryId, body.name, body.description || null, body.imageUrl || null, body.basePriceCents, body.preparationTimeMinutes, body.isAvailable, body.displayOrder],
        )
      ).rows[0];
      if (!updated) return undefined;
      const previousDiscount = (
        await client.query<StoredMenuDiscount>(
          'SELECT discount_type, value, starts_at, ends_at, is_active FROM menu_item_discounts WHERE menu_item_id=$1 FOR UPDATE',
          [updated.id],
        )
      ).rows[0];
      await client.query('DELETE FROM menu_item_variations WHERE menu_item_id=$1', [updated.id]);
      await client.query('DELETE FROM menu_item_add_on_groups WHERE menu_item_id=$1', [updated.id]);
      await client.query('DELETE FROM menu_item_discounts WHERE menu_item_id=$1', [updated.id]);
      await writeMenuItemConfiguration(client, updated.id, body);
      const promotionNotificationIds = shouldNotifyPromotion(previousDiscount, body.discount)
        ? await queueRestaurantPromotionNotifications(client, { restaurantId, menuItemId: updated.id, itemName: body.name, discount: body.discount! })
        : [];
      return { item: updated, promotionNotificationIds };
    });
    if (!item) return res.status(404).json({ error: 'Menu item or category not found' });
    for (const notificationId of item.promotionNotificationIds) void dispatchNotification(notificationId);
    return res.json({ item: item.item, promotionRecipientCount: item.promotionNotificationIds.length });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/menu/items/:id/promotion/notify', auth, async (req, res, next) => {
  try {
    const menuItemId = z.string().uuid().parse(req.params.id);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const promotion = await tx(async (client) => {
      const item = (
        await client.query<StoredMenuDiscount & { id: string; name: string }>(
          `SELECT i.id, i.name, d.discount_type, d.value, d.starts_at, d.ends_at, d.is_active
           FROM menu_items i JOIN menu_item_discounts d ON d.menu_item_id=i.id
           WHERE i.id=$1 AND i.restaurant_id=$2 FOR UPDATE OF i`,
          [menuItemId, restaurantId],
        )
      ).rows[0];
      if (!item) return undefined;
      if (!item.is_active || (item.ends_at && item.ends_at <= new Date())) return { notificationIds: [], unavailable: true };
      const discount = {
        discountType: item.discount_type,
        value: Number(item.value),
        startsAt: item.starts_at.toISOString(),
        endsAt: item.ends_at?.toISOString() || null,
        isActive: item.is_active,
      } satisfies NonNullable<MenuItemInput['discount']>;
      const notificationIds = await queueRestaurantPromotionNotifications(client, {
        restaurantId,
        menuItemId: item.id,
        itemName: item.name,
        discount,
      });
      return { notificationIds, unavailable: false };
    });
    if (!promotion) return res.status(404).json({ error: 'An active promotion was not found for this menu item' });
    if (promotion.unavailable) return res.status(409).json({ error: 'Only active, unexpired promotions can be sent to customers' });
    for (const notificationId of promotion.notificationIds) void dispatchNotification(notificationId);
    return res.json({ promotionRecipientCount: promotion.notificationIds.length });
  } catch (error) {
    next(error);
  }
});

router.delete('/owner/menu/items/:id', auth, async (req, res, next) => {
  try {
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const deleted = await pool.query('DELETE FROM menu_items WHERE id=$1 AND restaurant_id=$2 RETURNING id', [req.params.id, restaurantId]);
    if (!deleted.rowCount) return res.status(404).json({ error: 'Menu item not found' });
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.get('/geocode', auth, async (req, res, next) => {
  try {
    const { query } = z.object({ query: z.string().trim().min(2).max(200) }).parse(req.query);
    const place = await geocodeAddress(query);
    return res.json({ place });
  } catch (error) {
    if (error instanceof GeocodeLookupError) {
      const status = error.status === 'not-found' ? 404 : error.status === 'misconfigured' ? 503 : error.status === 'denied' ? 403 : 502;
      return res.status(status).json({ error: error.message });
    }
    next(error);
  }
});

router.get('/geocode/reverse', auth, async (req, res, next) => {
  try {
    const { lat, lng } = z.object({
      lat: z.coerce.number().finite().min(-90).max(90),
      lng: z.coerce.number().finite().min(-180).max(180),
    }).parse(req.query);
    const place = await reverseGeocode(lat, lng);
    return res.json({ place });
  } catch (error) {
    if (error instanceof GeocodeLookupError) {
      const status = error.status === 'not-found' ? 404 : error.status === 'misconfigured' ? 503 : error.status === 'denied' ? 403 : 502;
      return res.status(status).json({ error: error.message });
    }
    next(error);
  }
});

router.get('/addresses', auth, async (req, res, next) => {
  try {
    const addresses = await pool.query(
      'SELECT * FROM addresses WHERE user_id=$1 ORDER BY is_default DESC, created_at DESC',
      [req.userId],
    );
    return res.json({ addresses: addresses.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/addresses', auth, async (req, res, next) => {
  try {
    const body = z
      .object({
        label: z.string().min(1),
        recipientName: z.string().min(2),
        phone: z.string().min(5),
        line1: z.string().min(3),
        line2: z.string().optional(),
        city: z.string().min(2),
        state: z.string().optional(),
        postalCode: z.string().min(3),
        country: z.string().default('Malaysia'),
        isDefault: z.boolean().default(false),
        latitude: z.number().finite().min(-90).max(90).optional(),
        longitude: z.number().finite().min(-180).max(180).optional(),
      })
      .refine(
        ({ latitude, longitude }) => (latitude === undefined) === (longitude === undefined),
        { message: 'Latitude and longitude must be provided together.' },
      )
      .parse(req.body);
    const address = await tx(async (client) => {
      if (body.isDefault) {
        await client.query('UPDATE addresses SET is_default=false WHERE user_id=$1', [req.userId]);
      }
      return (
        await client.query(
          `INSERT INTO addresses(user_id, label, recipient_name, phone, line1, line2, city, state, postal_code, country, is_default, latitude, longitude)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
          [
            req.userId,
            body.label,
            body.recipientName,
            body.phone,
            body.line1,
            body.line2 || null,
            body.city,
            body.state || null,
            body.postalCode,
            body.country,
            body.isDefault,
            body.latitude ?? null,
            body.longitude ?? null,
          ],
        )
      ).rows[0];
    });
    return res.status(201).json({ address });
  } catch (error) {
    next(error);
  }
});

router.delete('/addresses/:id', auth, async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid address id' });
    await pool.query('DELETE FROM addresses WHERE id=$1 AND user_id=$2', [id.data, req.userId]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.patch('/addresses/:id/default', auth, async (req, res, next) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid address id' });
    const address = await tx(async (client) => {
      const owned = await client.query('SELECT 1 FROM addresses WHERE id=$1 AND user_id=$2', [
        id.data,
        req.userId,
      ]);
      if (!owned.rowCount) return undefined;
      await client.query('UPDATE addresses SET is_default=false WHERE user_id=$1', [req.userId]);
      return (
        await client.query('UPDATE addresses SET is_default=true WHERE id=$1 RETURNING *', [id.data])
      ).rows[0];
    });
    if (!address) return res.status(404).json({ error: 'Address not found' });
    return res.json({ address });
  } catch (error) {
    next(error);
  }
});

router.get('/restaurants', auth, async (req, res, next) => {
  try {
    const restaurants = await pool.query(
      `SELECT r.id, r.name, r.description, r.cuisine, r.cuisine_categories AS "cuisineCategories", r.business_hours AS "businessHours", r.city,
              r.logo_url AS "logoUrl", r.banner_url AS "bannerUrl",
              r.status, r.delivery_radius_km::float AS "deliveryRadiusKm", r.minimum_order_cents AS "minimumOrderCents",
              (f.user_id IS NOT NULL) AS "isFavorite"
       FROM restaurants r
       LEFT JOIN favorites f ON f.restaurant_id = r.id AND f.user_id = $1
       ORDER BY r.name`,
      [req.userId],
    );
    return res.json({ restaurants: restaurants.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/restaurants/:id/menu', auth, async (req, res, next) => {
  try {
    const restaurant = (
      await pool.query(
        `SELECT id, name, description, cuisine, cuisine_categories AS "cuisineCategories", business_hours AS "businessHours", city,
                logo_url AS "logoUrl", banner_url AS "bannerUrl", status,
                delivery_radius_km::float AS "deliveryRadiusKm", minimum_order_cents AS "minimumOrderCents"
         FROM restaurants WHERE id=$1`,
        [req.params.id],
      )
    ).rows[0];
    if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
    const [categoryResult, itemResult, variationResult, variationOptionResult, addOnGroupResult, addOnResult] = await Promise.all([
      pool.query(`SELECT id, name, description, display_order AS "displayOrder" FROM menu_categories WHERE restaurant_id=$1 AND is_available=true ORDER BY display_order, created_at`, [restaurant.id]),
      pool.query(`SELECT i.id, i.category_id AS "categoryId", i.name, i.description, i.image_url AS "imageUrl", i.base_price_cents AS "basePriceCents", i.preparation_time_minutes AS "preparationTimeMinutes",
          CASE WHEN d.is_active AND d.starts_at <= now() AND (d.ends_at IS NULL OR d.ends_at > now()) THEN
            CASE WHEN d.discount_type='PERCENTAGE' THEN GREATEST(0, ROUND(i.base_price_cents * (1 - d.value / 100.0))::int) ELSE GREATEST(0, i.base_price_cents - d.value) END
          ELSE i.base_price_cents END AS "currentPriceCents",
          CASE WHEN d.is_active AND d.starts_at <= now() AND (d.ends_at IS NULL OR d.ends_at > now()) THEN d.discount_type ELSE NULL END AS "discountType",
          CASE WHEN d.is_active AND d.starts_at <= now() AND (d.ends_at IS NULL OR d.ends_at > now()) THEN d.value ELSE NULL END AS "discountValue"
         FROM menu_items i JOIN menu_categories c ON c.id=i.category_id
         LEFT JOIN menu_item_discounts d ON d.menu_item_id=i.id
         WHERE i.restaurant_id=$1 AND i.is_available=true AND c.is_available=true ORDER BY i.display_order, i.created_at`, [restaurant.id]),
      pool.query(`SELECT v.id, v.menu_item_id AS "menuItemId", v.name, v.min_selections AS "minSelections", v.max_selections AS "maxSelections", v.is_required AS "isRequired", v.display_order AS "displayOrder" FROM menu_item_variations v JOIN menu_items i ON i.id=v.menu_item_id WHERE i.restaurant_id=$1 AND i.is_available=true ORDER BY v.display_order`, [restaurant.id]),
      pool.query(`SELECT o.id, o.variation_id AS "variationId", o.name, o.price_delta_cents AS "priceCents", o.display_order AS "displayOrder" FROM menu_item_variation_options o JOIN menu_item_variations v ON v.id=o.variation_id JOIN menu_items i ON i.id=v.menu_item_id WHERE i.restaurant_id=$1 AND i.is_available=true AND o.is_available=true ORDER BY o.display_order`, [restaurant.id]),
      pool.query(`SELECT g.id, g.menu_item_id AS "menuItemId", g.name, g.min_selections AS "minSelections", g.max_selections AS "maxSelections", g.is_required AS "isRequired", g.display_order AS "displayOrder" FROM menu_item_add_on_groups g JOIN menu_items i ON i.id=g.menu_item_id WHERE i.restaurant_id=$1 AND i.is_available=true ORDER BY g.display_order`, [restaurant.id]),
      pool.query(`SELECT a.id, a.add_on_group_id AS "addOnGroupId", a.name, a.price_cents AS "priceCents", a.display_order AS "displayOrder" FROM menu_item_add_ons a JOIN menu_item_add_on_groups g ON g.id=a.add_on_group_id JOIN menu_items i ON i.id=g.menu_item_id WHERE i.restaurant_id=$1 AND i.is_available=true AND a.is_available=true ORDER BY a.display_order`, [restaurant.id]),
    ]);
    const items = itemResult.rows.map((item) => ({
      ...item,
      variations: variationResult.rows.filter((variation) => variation.menuItemId === item.id).map((variation) => ({ ...variation, options: variationOptionResult.rows.filter((option) => option.variationId === variation.id) })),
      addOnGroups: addOnGroupResult.rows.filter((group) => group.menuItemId === item.id).map((group) => ({ ...group, options: addOnResult.rows.filter((option) => option.addOnGroupId === group.id) })),
    }));
    return res.json({ restaurant, categories: categoryResult.rows.map((category) => ({ ...category, items: items.filter((item) => item.categoryId === category.id) })) });
  } catch (error) {
    next(error);
  }
});

router.get('/coupons', auth, async (req, res, next) => {
  try {
    const restaurantId = z.string().uuid().optional().safeParse(req.query.restaurantId);
    if (!restaurantId.success) return res.status(400).json({ error: 'Invalid restaurant id' });
    const coupons = await tx(async (client) => {
      await ensureLoyaltyRewardCoupons(client, req.userId!);
      return client.query(
        `SELECT code, discount_type AS "discountType", value, min_order_cents AS "minOrderCents", description,
                restaurant_id AS "restaurantId", ends_at AS "endsAt", false AS "isLoyaltyReward", NULL::int AS "thresholdPoints"
         FROM coupons
         WHERE is_active=true AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())
           AND (restaurant_id IS NULL OR restaurant_id=$1)
         UNION ALL
         SELECT code, 'FIXED_AMOUNT' AS "discountType", value_cents AS value, 0 AS "minOrderCents", 'RM2 loyalty reward' AS description,
                NULL::uuid AS "restaurantId", NULL::timestamptz AS "endsAt", true AS "isLoyaltyReward", threshold_points AS "thresholdPoints"
         FROM loyalty_reward_coupons
         WHERE user_id=$2 AND redeemed_at IS NULL
         ORDER BY "isLoyaltyReward" DESC, "restaurantId" NULLS LAST, code`,
        [restaurantId.data || null, req.userId],
      );
    });
    return res.json({ coupons: coupons.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/favorites', auth, async (req, res, next) => {
  try {
    const favorites = await pool.query(
      `SELECT f.restaurant_id AS "restaurantId", r.name, r.cuisine, r.city, f.created_at AS "createdAt"
       FROM favorites f
       LEFT JOIN restaurants r ON r.id = f.restaurant_id
       WHERE f.user_id=$1 ORDER BY f.created_at DESC`,
      [req.userId],
    );
    return res.json({ favorites: favorites.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/favorites/:restaurantId', auth, async (req, res, next) => {
  try {
    const restaurantId = z.string().uuid().safeParse(req.params.restaurantId);
    if (!restaurantId.success) return res.status(400).json({ error: 'Invalid restaurant id' });
    await pool.query('INSERT INTO favorites(user_id, restaurant_id) VALUES($1, $2) ON CONFLICT DO NOTHING', [
      req.userId,
      restaurantId.data,
    ]);
    return res.status(201).json({ favorite: true });
  } catch (error) {
    next(error);
  }
});

router.delete('/favorites/:restaurantId', auth, async (req, res, next) => {
  try {
    const restaurantId = z.string().uuid().safeParse(req.params.restaurantId);
    if (!restaurantId.success) return res.status(400).json({ error: 'Invalid restaurant id' });
    await pool.query('DELETE FROM favorites WHERE user_id=$1 AND restaurant_id=$2', [
      req.userId,
      restaurantId.data,
    ]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.get('/orders', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const orders = await pool.query(
      `SELECT o.id, o.status, o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              o.restaurant_id AS "restaurantId", r.name AS "restaurantName", rider.full_name AS "riderName",
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id = o.id AND v.user_id = o.user_id) AS "reviewed"
       FROM orders o
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN users rider ON rider.id = o.rider_user_id
       WHERE o.user_id=$1 ORDER BY o.created_at DESC`,
      [req.userId],
    );
    return res.json({ orders: orders.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/orders/:id', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const orderId = z.string().uuid().safeParse(req.params.id);
    if (!orderId.success) return res.status(400).json({ error: 'Invalid order id' });
    const order = (
      await pool.query(
        `SELECT o.id, o.status, o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
                o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
                o.restaurant_id AS "restaurantId", r.name AS "restaurantName", r.address AS "restaurantAddress",
                rider.full_name AS "riderName"
         FROM orders o
         LEFT JOIN restaurants r ON r.id=o.restaurant_id
         LEFT JOIN users rider ON rider.id=o.rider_user_id
         WHERE o.id=$1 AND o.user_id=$2`,
        [orderId.data, req.userId],
      )
    ).rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const [items, events] = await Promise.all([
      pool.query(
        `SELECT item_name AS "itemName", unit_price_cents AS "unitPriceCents", quantity, selections, line_total_cents AS "lineTotalCents"
         FROM order_items WHERE order_id=$1 ORDER BY created_at`,
        [order.id],
      ),
      pool.query(
        `SELECT e.status, e.note, e.created_at AS "createdAt", u.full_name AS "actorName"
         FROM order_status_events e LEFT JOIN users u ON u.id=e.actor_user_id
         WHERE e.order_id=$1 ORDER BY e.created_at`,
        [order.id],
      ),
    ]);
    return res.json({ order, items: items.rows, events: events.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/orders', auth, async (req, res, next) => {
  try {
    const body = checkoutSchema.parse(req.body);
    const order = await tx(async (client) => {
      const calculatedLines: Array<{ menuItemId: string; itemName: string; unitPriceCents: number; quantity: number; selections: unknown[]; lineTotalCents: number }> = [];
      let restaurantId: string | undefined;
      let minimumOrderCents = 0;
      const address = (
        await client.query(
          `SELECT label, recipient_name AS "recipientName", phone, line1, line2, city, state, postal_code AS "postalCode", country
           FROM addresses WHERE id=$1 AND user_id=$2`,
          [body.addressId, req.userId],
        )
      ).rows[0];
      if (!address) throw new OrderValidationError('Choose one of your saved delivery addresses before checkout');

      for (const line of body.items) {
        const menuItem = (
          await client.query(
            `SELECT i.id, i.name, i.base_price_cents, i.is_available, c.is_available AS category_available,
                    r.id AS restaurant_id, r.status AS restaurant_status, r.minimum_order_cents,
                    d.discount_type, d.value, d.starts_at, d.ends_at, d.is_active
             FROM menu_items i
             JOIN menu_categories c ON c.id=i.category_id
             JOIN restaurants r ON r.id=i.restaurant_id
             LEFT JOIN menu_item_discounts d ON d.menu_item_id=i.id
             WHERE i.id=$1 FOR SHARE OF i`,
            [line.menuItemId],
          )
        ).rows[0];
        if (!menuItem || !menuItem.is_available || !menuItem.category_available) throw new OrderValidationError('One of the selected menu items is no longer available');
        if (!['OPEN', 'BUSY'].includes(menuItem.restaurant_status)) throw new OrderValidationError('This restaurant is not accepting orders right now');
        if (restaurantId && restaurantId !== menuItem.restaurant_id) throw new OrderValidationError('An order can only contain items from one restaurant');
        restaurantId = menuItem.restaurant_id;
        minimumOrderCents = Number(menuItem.minimum_order_cents);

        const [variationGroups, variationOptions, addOnGroups, addOns] = await Promise.all([
          client.query(`SELECT id, name, min_selections, max_selections FROM menu_item_variations WHERE menu_item_id=$1`, [menuItem.id]),
          client.query(`SELECT o.id, o.variation_id, o.name, o.price_delta_cents, o.is_available FROM menu_item_variation_options o JOIN menu_item_variations v ON v.id=o.variation_id WHERE v.menu_item_id=$1`, [menuItem.id]),
          client.query(`SELECT id, name, min_selections, max_selections FROM menu_item_add_on_groups WHERE menu_item_id=$1`, [menuItem.id]),
          client.query(`SELECT a.id, a.add_on_group_id, a.name, a.price_cents, a.is_available FROM menu_item_add_ons a JOIN menu_item_add_on_groups g ON g.id=a.add_on_group_id WHERE g.menu_item_id=$1`, [menuItem.id]),
        ]);
        if (new Set(line.variationOptionIds).size !== line.variationOptionIds.length || new Set(line.addOnIds).size !== line.addOnIds.length) throw new OrderValidationError('A menu option can only be selected once');

        const selectedVariations = line.variationOptionIds.map((id) => variationOptions.rows.find((option) => option.id === id));
        const selectedAddOns = line.addOnIds.map((id) => addOns.rows.find((option) => option.id === id));
        if (selectedVariations.some((option) => !option || !option.is_available) || selectedAddOns.some((option) => !option || !option.is_available)) throw new OrderValidationError('One of your selected options is no longer available');
        for (const group of variationGroups.rows) {
          const count = selectedVariations.filter((option) => option?.variation_id === group.id).length;
          if (count < group.min_selections || count > group.max_selections) throw new OrderValidationError(`Select between ${group.min_selections} and ${group.max_selections} option(s) for ${group.name}`);
        }
        for (const group of addOnGroups.rows) {
          const count = selectedAddOns.filter((option) => option?.add_on_group_id === group.id).length;
          if (count < group.min_selections || count > group.max_selections) throw new OrderValidationError(`Select between ${group.min_selections} and ${group.max_selections} option(s) for ${group.name}`);
        }

        const basePriceCents = effectiveBasePrice(Number(menuItem.base_price_cents), menuItem);
        const selections = [
          ...selectedVariations.map((option) => ({ type: 'variation', name: option!.name, priceCents: Number(option!.price_delta_cents) })),
          ...selectedAddOns.map((option) => ({ type: 'add_on', name: option!.name, priceCents: Number(option!.price_cents) })),
        ];
        const unitPriceCents = basePriceCents + selections.reduce((sum, selection) => sum + selection.priceCents, 0);
        calculatedLines.push({ menuItemId: menuItem.id, itemName: menuItem.name, unitPriceCents, quantity: line.quantity, selections, lineTotalCents: unitPriceCents * line.quantity });
      }

      const subtotalCents = calculatedLines.reduce((sum, line) => sum + line.lineTotalCents, 0);
      if (!restaurantId) throw new OrderValidationError('Add at least one menu item to your order');
      if (subtotalCents < minimumOrderCents) throw new OrderValidationError(`Minimum order is RM ${(minimumOrderCents / 100).toFixed(2)}`);
      let discountCents = 0;
      let couponCode: string | null = null;
      let loyaltyRewardId: string | null = null;
      if (body.couponCode) {
        const coupon = (
          await client.query(
            `SELECT code, restaurant_id, discount_type, value, min_order_cents, starts_at, ends_at, is_active
             FROM coupons WHERE code=$1 FOR SHARE`,
            [body.couponCode],
          )
        ).rows[0];
        if (coupon) {
          if (!coupon.is_active || coupon.starts_at > new Date() || (coupon.ends_at && coupon.ends_at <= new Date())) {
            throw new OrderValidationError('This coupon is not active');
          }
          if (coupon.restaurant_id && coupon.restaurant_id !== restaurantId) throw new OrderValidationError('This coupon cannot be used at this restaurant');
          if (subtotalCents < Number(coupon.min_order_cents)) throw new OrderValidationError(`This coupon requires an order of at least RM ${(Number(coupon.min_order_cents) / 100).toFixed(2)}`);
          discountCents = coupon.discount_type === 'PERCENTAGE'
            ? Math.round(subtotalCents * (Number(coupon.value) / 100))
            : Number(coupon.value);
          couponCode = coupon.code;
        } else {
          const reward = (
            await client.query(
              `SELECT id, user_id, code, value_cents, redeemed_order_id
               FROM loyalty_reward_coupons WHERE code=$1 FOR UPDATE`,
              [body.couponCode],
            )
          ).rows[0];
          if (!reward) throw new OrderValidationError('This coupon is not active');
          if (reward.user_id !== req.userId) throw new OrderValidationError('This loyalty reward belongs to another customer');
          if (reward.redeemed_order_id) throw new OrderValidationError('This loyalty reward has already been used');
          discountCents = Number(reward.value_cents);
          couponCode = reward.code;
          loyaltyRewardId = reward.id;
        }
        discountCents = Math.min(subtotalCents, discountCents);
      }
      const totalCents = subtotalCents - discountCents;
      const created = (
        await client.query(
          `INSERT INTO orders(user_id, restaurant_id, status, subtotal_cents, discount_cents, coupon_code, delivery_address, total_cents)
           VALUES($1, $2, 'PENDING', $3, $4, $5, $6, $7)
           RETURNING id, status, subtotal_cents AS "subtotalCents", discount_cents AS "discountCents", coupon_code AS "couponCode",
                     total_cents AS "totalCents", restaurant_id AS "restaurantId", created_at AS "createdAt", updated_at AS "updatedAt"`,
          [req.userId, restaurantId, subtotalCents, discountCents, couponCode, JSON.stringify(address), totalCents],
        )
      ).rows[0];
      if (loyaltyRewardId) {
        const redeemed = await client.query(
          `UPDATE loyalty_reward_coupons
           SET redeemed_order_id=$2, redeemed_at=now()
           WHERE id=$1 AND redeemed_order_id IS NULL`,
          [loyaltyRewardId, created.id],
        );
        if (redeemed.rowCount !== 1) throw new OrderValidationError('This loyalty reward has already been used');
      }
      for (const line of calculatedLines) {
        await client.query(
          `INSERT INTO order_items(order_id, menu_item_id, item_name, unit_price_cents, quantity, selections, line_total_cents)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [created.id, line.menuItemId, line.itemName, line.unitPriceCents, line.quantity, JSON.stringify(line.selections), line.lineTotalCents],
        );
      }
      await addOrderStatusEvent(client, created.id, 'PENDING', req.userId!);
      const notificationId = await queueOrderNotification(client, created.id, 'ORDER_PLACED', req.userId);
      return { ...created, notificationId };
    });
    if (order.notificationId) void dispatchNotification(order.notificationId);
    return res.status(201).json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.get('/owner/orders', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const orders = await pool.query(
      `SELECT o.id, o.status, o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress",
              o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              customer.full_name AS "customerName", customer.phone AS "customerPhone",
              COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity, 'lineTotalCents', oi.line_total_cents) ORDER BY oi.created_at)
                        FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items
       FROM orders o
       JOIN users customer ON customer.id=o.user_id
       WHERE o.restaurant_id=$1
       ORDER BY CASE o.status WHEN 'PENDING' THEN 0 WHEN 'CONFIRMED' THEN 1 WHEN 'PREPARING' THEN 2 WHEN 'READY' THEN 3 ELSE 4 END, o.created_at DESC`,
      [restaurantId],
    );
    return res.json({ orders: orders.rows });
  } catch (error) {
    next(error);
  }
});

router.patch('/owner/orders/:id', auth, async (req, res, next) => {
  try {
    const body = restaurantOrderActionSchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const transition = {
      ACCEPT: { from: 'PENDING', to: 'CONFIRMED' },
      REJECT: { from: 'PENDING', to: 'CANCELLED' },
      PREPARE: { from: 'CONFIRMED', to: 'PREPARING' },
      READY: { from: 'PREPARING', to: 'READY' },
    }[body.action];
    const order = await tx(async (client) => {
      const current = (
        await client.query<{ id: string; user_id: string; status: string }>(
          'SELECT id, user_id, status FROM orders WHERE id=$1 AND restaurant_id=$2 FOR UPDATE',
          [req.params.id, restaurantId],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.status !== transition.from) throw new OrderValidationError(`This order cannot be marked ${transition.to.toLowerCase()} right now`);
      const updated = (
        await client.query(
          `UPDATE orders SET status=$2, updated_at=now() WHERE id=$1
           RETURNING id, status, updated_at AS "updatedAt"`,
          [current.id, transition.to],
        )
      ).rows[0];
      await addOrderStatusEvent(client, current.id, transition.to, req.userId!, body.note);
      const notificationId = transition.to === 'CONFIRMED'
        ? await queueOrderNotification(client, current.id, 'ORDER_ACCEPTED', req.userId)
        : transition.to === 'CANCELLED'
          ? await queueOrderNotification(client, current.id, 'ORDER_CANCELLED', req.userId, body.note)
          : undefined;
      return { ...updated, notificationId };
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.notificationId) void dispatchNotification(order.notificationId);
    return res.json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.get('/rider/orders/available', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const orders = await pool.query(
      `SELECT o.id, o.total_cents AS "totalCents", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", r.name AS "restaurantName", r.address AS "restaurantAddress",
              customer.full_name AS "customerName", customer.phone AS "customerPhone",
              COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
                        FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       JOIN users customer ON customer.id=o.user_id
       WHERE o.status='READY' AND o.rider_user_id IS NULL
       ORDER BY o.updated_at ASC`,
    );
    return res.json({ orders: orders.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/orders/active', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const orders = await pool.query(
      `SELECT o.id, o.status, o.total_cents AS "totalCents", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              r.name AS "restaurantName", r.address AS "restaurantAddress", customer.full_name AS "customerName", customer.phone AS "customerPhone",
              COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
                        FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       JOIN users customer ON customer.id=o.user_id
       WHERE o.rider_user_id=$1 AND o.status='PICKED_UP'
       ORDER BY o.updated_at ASC`,
      [req.userId],
    );
    return res.json({ orders: orders.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/orders/:id/pickup', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const order = await tx(async (client) => {
      const active = await client.query("SELECT 1 FROM orders WHERE rider_user_id=$1 AND status='PICKED_UP' LIMIT 1 FOR UPDATE", [req.userId]);
      if (active.rowCount) throw new OrderValidationError('Complete your current delivery before accepting another pickup');
      const current = (
        await client.query<{ id: string; status: string; rider_user_id: string | null }>(
          'SELECT id, status, rider_user_id FROM orders WHERE id=$1 FOR UPDATE',
          [req.params.id],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.status !== 'READY' || current.rider_user_id) throw new OrderValidationError('This order is no longer available for pickup');
      const updated = (
        await client.query(
          `UPDATE orders SET rider_user_id=$2, status='PICKED_UP', updated_at=now() WHERE id=$1
           RETURNING id, status, updated_at AS "updatedAt"`,
          [current.id, req.userId],
        )
      ).rows[0];
      await addOrderStatusEvent(client, current.id, 'PICKED_UP', req.userId!);
      const notificationId = await queueOrderNotification(client, current.id, 'RIDER_ASSIGNED', req.userId);
      return { ...updated, notificationId };
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.notificationId) void dispatchNotification(order.notificationId);
    return res.json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.post('/rider/orders/:id/deliver', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const order = await tx(async (client) => {
      const current = (
        await client.query<{ id: string; user_id: string; total_cents: number; status: string }>(
          "SELECT id, user_id, total_cents, status FROM orders WHERE id=$1 AND rider_user_id=$2 FOR UPDATE",
          [req.params.id, req.userId],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.status !== 'PICKED_UP') throw new OrderValidationError('Only picked-up orders can be delivered');
      const updated = (
        await client.query(
          `UPDATE orders SET status='DELIVERED', updated_at=now() WHERE id=$1
           RETURNING id, status, updated_at AS "updatedAt"`,
          [current.id],
        )
      ).rows[0];
      await addOrderStatusEvent(client, current.id, 'DELIVERED', req.userId!);
      const loyalty = (
        await client.query<{ points: number }>(
        `WITH earned AS (
           INSERT INTO loyalty_ledger(user_id, points, reason, order_id)
           VALUES($1, $2, 'ORDER_DELIVERED', $3)
           ON CONFLICT DO NOTHING
           RETURNING user_id, points
         )
         UPDATE users u SET loyalty_points=u.loyalty_points + earned.points, updated_at=now()
         FROM earned WHERE u.id=earned.user_id
         RETURNING u.loyalty_points AS points`,
        [current.user_id, Math.floor(Number(current.total_cents) / 100), current.id],
        )
      ).rows[0];
      const unlockedRewards = loyalty ? await ensureLoyaltyRewardCoupons(client, current.user_id) : [];
      const notificationId = await queueOrderNotification(client, current.id, 'DELIVERED', req.userId);
      const rewardNotificationId = unlockedRewards.length
        ? await queueUserNotification(client, {
            userId: current.user_id,
            type: 'PROMOTION',
            title: 'RM2 loyalty reward unlocked',
            message: unlockedRewards.length === 1
              ? `You reached ${unlockedRewards[0].thresholdPoints} loyalty points and unlocked an RM 2 coupon. Use ${unlockedRewards[0].code} at checkout from any restaurant.`
              : `You reached ${unlockedRewards[unlockedRewards.length - 1].thresholdPoints} loyalty points and unlocked ${unlockedRewards.length} RM 2 coupons. Use them at checkout from any restaurant.`,
            metadata: {
              loyaltyReward: true,
              codes: unlockedRewards.map((reward) => reward.code),
              thresholdPoints: unlockedRewards.map((reward) => reward.thresholdPoints),
              valueCents: loyaltyRewardValueCents,
            },
          })
        : undefined;
      return { ...updated, notificationIds: [notificationId, rewardNotificationId].filter((id): id is string => Boolean(id)) };
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    for (const notificationId of order.notificationIds) void dispatchNotification(notificationId);
    return res.json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.get('/payment-methods', auth, async (req, res, next) => {
  try {
    const paymentMethods = await pool.query(
      'SELECT id, provider, brand, last4, exp_month AS "expMonth", exp_year AS "expYear", is_default AS "isDefault" FROM payment_methods WHERE user_id=$1 ORDER BY is_default DESC, created_at DESC',
      [req.userId],
    );
    return res.json({ paymentMethods: paymentMethods.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/payment-methods', auth, async (req, res, next) => {
  try {
    const body = z
      .object({
        provider: z.string().min(2),
        providerPaymentMethodId: z.string().min(8),
        brand: z.string().max(30).optional(),
        last4: z.string().regex(/^\d{4}$/).optional(),
        expMonth: z.number().int().min(1).max(12).optional(),
        expYear: z.number().int().min(2024).max(2100).optional(),
        isDefault: z.boolean().default(false),
      })
      .parse(req.body);
    const paymentMethod = await tx(async (client) => {
      if (body.isDefault) {
        await client.query('UPDATE payment_methods SET is_default=false WHERE user_id=$1', [req.userId]);
      }
      return (
        await client.query(
          `INSERT INTO payment_methods(user_id, provider, provider_payment_method_id, brand, last4, exp_month, exp_year, is_default)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id, provider, brand, last4, exp_month AS "expMonth", exp_year AS "expYear", is_default AS "isDefault"`,
          [
            req.userId,
            body.provider,
            body.providerPaymentMethodId,
            body.brand || null,
            body.last4 || null,
            body.expMonth || null,
            body.expYear || null,
            body.isDefault,
          ],
        )
      ).rows[0];
    });
    return res.status(201).json({ paymentMethod });
  } catch (error) {
    next(error);
  }
});

router.delete('/payment-methods/:id', auth, async (req, res, next) => {
  try {
    await pool.query('DELETE FROM payment_methods WHERE id=$1 AND user_id=$2', [req.params.id, req.userId]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.patch('/payment-methods/:id/default', auth, async (req, res, next) => {
  try {
    const paymentMethod = await tx(async (client) => {
      await client.query('UPDATE payment_methods SET is_default=false WHERE user_id=$1', [req.userId]);
      return (
        await client.query(
          `UPDATE payment_methods SET is_default=true WHERE id=$1 AND user_id=$2
           RETURNING id, provider, brand, last4, exp_month AS "expMonth", exp_year AS "expYear", is_default AS "isDefault"`,
          [req.params.id, req.userId],
        )
      ).rows[0];
    });
    if (!paymentMethod) return res.status(404).json({ error: 'Payment method not found' });
    return res.json({ paymentMethod });
  } catch (error) {
    next(error);
  }
});

router.get('/reviews', auth, async (req, res, next) => {
  try {
    const reviews = await pool.query(
      `SELECT v.id, v.rating, v.comment, v.created_at AS "createdAt",
              v.restaurant_id AS "restaurantId", r.name AS "restaurantName", v.order_id AS "orderId"
       FROM reviews v
       LEFT JOIN restaurants r ON r.id = v.restaurant_id
       WHERE v.user_id=$1 ORDER BY v.created_at DESC`,
      [req.userId],
    );
    return res.json({ reviews: reviews.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/reviews', auth, async (req, res, next) => {
  try {
    const body = z
      .object({
        orderId: z.string().uuid(),
        restaurantId: z.string().uuid().optional(),
        rating: z.number().int().min(1).max(5),
        comment: z.string().max(1000).optional(),
      })
      .parse(req.body);
    const eligible = await pool.query(
      "SELECT restaurant_id FROM orders WHERE id=$1 AND user_id=$2 AND status='DELIVERED'",
      [body.orderId, req.userId],
    );
    if (!eligible.rowCount) return res.status(403).json({ error: 'Only delivered orders can be reviewed' });

    const restaurantId = eligible.rows[0].restaurant_id || body.restaurantId;
    if (!restaurantId) return res.status(400).json({ error: 'This order has no restaurant to review' });

    const review = (
      await pool.query(
        'INSERT INTO reviews(user_id, restaurant_id, order_id, rating, comment) VALUES($1, $2, $3, $4, $5) RETURNING *',
        [req.userId, restaurantId, body.orderId, body.rating, body.comment || null],
      )
    ).rows[0];
    return res.status(201).json({ review });
  } catch (error) {
    next(error);
  }
});

router.get('/loyalty', auth, async (req, res, next) => {
  try {
    const loyalty = await tx(async (client) => {
      const user = (
        await client.query<{ points: number }>('SELECT loyalty_points AS points FROM users WHERE id=$1 FOR UPDATE', [req.userId])
      ).rows[0];
      if (!user) throw new OrderValidationError('Account not found');
      await ensureLoyaltyRewardCoupons(client, req.userId!);
      const [ledger, rewards] = await Promise.all([
        client.query(
          'SELECT points, reason, order_id AS "orderId", created_at AS "createdAt" FROM loyalty_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
          [req.userId],
        ),
        client.query<LoyaltyRewardCoupon>(
          `SELECT code, threshold_points AS "thresholdPoints", value_cents AS "valueCents", issued_at AS "issuedAt"
           FROM loyalty_reward_coupons
           WHERE user_id=$1 AND redeemed_at IS NULL
           ORDER BY threshold_points, issued_at`,
          [req.userId],
        ),
      ]);
      return { points: user.points, ledger: ledger.rows, rewards: rewards.rows };
    });
    return res.json(loyalty);
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(404).json({ error: error.message });
    next(error);
  }
});
