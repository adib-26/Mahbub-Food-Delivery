import { Router, type CookieOptions, type Request, type Response } from 'express';
import { z } from 'zod';
import { type PoolClient } from 'pg';
import {
  analyticsRangeSchema,
  formatAdminAnalyticsCsv,
  formatOwnerAnalyticsCsv,
  getAdminAnalytics,
  getOwnerAnalytics,
} from './analytics';
import { auth, hashPassword, hashToken, issueTokens, randomToken, verifyPasswordOrPlaceholder, verifyRefreshToken } from './auth';
import { isRestaurantWithinBusinessHours } from './businessHours';
import { customerCancellationError, customerCancellationFor, hasOpenCancellationRequest } from './cancellationPolicy';
import { cashOrderPolicy, cashOrderStanding } from './cashOrderPolicy';
import {
  couponLimitError,
  EmailNotVerifiedError,
  generateWhatsAppCode,
  hashWhatsAppCode,
  malaysiaDate,
  riderDocumentExpiryError,
  riderDocumentSetError,
  whatsAppCodeMatches,
} from './accountPolicy';
import { decodeCursor, pageAfter, pageLimitSchema } from './pagination';
import { userRateLimit } from './rateLimit';
import { distanceKm, isWithinDeliveryRadius, validCoordinates, type Coordinates } from './delivery';
import { pool, tx } from './db';
import { geocodeAddress, GeocodeLookupError, reverseGeocode } from './geocode';
import { sendLink, sendNotificationEmail } from './mailer';
import {
  deleteStoredFiles,
  isImageDataUrl,
  isOwnFileUrl,
  presentFileUrl,
  resolveImageInput,
  StagedUploads,
} from './storage';
import {
  assertStripeCheckoutMatchesOrder,
  constructStripeWebhookEvent,
  readChargeRefund,
  readDispute,
  createOrderCheckoutSession,
  expireCheckoutSession,
  getStripe,
  isStripeConfigured,
  refundCheckoutPayment,
  stripeCurrency,
  StripeCheckoutMismatchError,
  StripeConfigError,
  StripeSessionNotLinkedError,
  stripePublishableKey,
} from './stripe';
import { recordExternalDispute, recordExternalRefund } from './stripeEvents';
import { isWhatsAppConfigured, sendNotificationWhatsApp, toStoredPhone, WhatsAppConfigError, WhatsAppDeliveryError } from './whatsapp';

export const router = Router();

export async function assertEmailVerified(userId: string) {
  const verified = await pool.query('SELECT 1 FROM users WHERE id=$1 AND email_verified_at IS NOT NULL', [userId]);
  if (!verified.rowCount) throw new EmailNotVerifiedError();
}

export function whatsAppCodeSecret() {
  return process.env.JWT_ACCESS_SECRET || 'dev-access-secret';
}

export function sendGeocodeError(error: unknown, res: Response) {
  if (!(error instanceof GeocodeLookupError)) return false;
  const status = error.status === 'not-found' ? 404 : error.status === 'misconfigured' ? 503 : error.status === 'denied' ? 403 : 502;
  res.status(status).json({ error: error.message });
  return true;
}

export async function geocodeRestaurantAddress(address: string, city: string): Promise<Coordinates> {
  const place = await geocodeAddress(`${address}, ${city}, Malaysia`, { country: 'Malaysia' });
  const coordinates = validCoordinates(place.geometry.location.lat, place.geometry.location.lng);
  if (!coordinates) throw new GeocodeLookupError('We could not find that restaurant address in Malaysia. Try a fuller address.', 'not-found');
  return coordinates;
}

export function savedAddressSearchText(address: {
  line1: string;
  line2?: string | null;
  city: string;
  state?: string | null;
  postalCode: string;
  country: string;
}) {
  return [address.line1, address.line2, address.city, address.state, address.postalCode, address.country]
    .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
    .join(', ');
}

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());
export const passwordSchema = z.string().min(8).max(72);
export const accountRoleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);
export const reviewTargetSchema = z.enum(['RESTAURANT', 'RIDER']);
export const customerReviewSchema = z.object({
  orderId: z.uuid(),
  // Defaulting maintains support for customers using the original restaurant-only form.
  target: reviewTargetSchema.default('RESTAURANT'),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});
export type ReviewTarget = z.infer<typeof reviewTargetSchema>;
export const genericEmailMessage = 'If an account exists, an email has been sent.';
export const restaurantStatusSchema = z.enum(['OPEN', 'BUSY', 'CLOSED']);
export const restaurantIdQuerySchema = z.object({ restaurantId: z.uuid().optional() });
export const pendingOrderExpiryHours = Math.max(1, Number(process.env.PENDING_ORDER_EXPIRY_HOURS) || 2);
// Stripe closes a Checkout Session at its own expires_at. Waiting a little longer before
// cancelling locally means a payment completed in the final seconds is never cancelled.
export const stripeCheckoutGraceMinutes = 5;
export const configuredPromotionCooldownHours = Number(process.env.PROMOTION_NOTIFY_COOLDOWN_HOURS);
// Each menu item can broadcast its offer to customers at most once per cooldown window.
export const promotionNotifyCooldownHours = process.env.PROMOTION_NOTIFY_COOLDOWN_HOURS?.trim() && Number.isFinite(configuredPromotionCooldownHours)
  ? Math.max(0, configuredPromotionCooldownHours)
  : 24;
// A new upload (data URL, checked by file signature), the URL the API returned for the
// current image, or an external https URL. resolveImageInput applies the full rules.
export const restaurantImageSchema = z
  .string()
  .max(1_500_000)
  .refine((value) => isImageDataUrl(value) || isOwnFileUrl(value) || /^https:\/\/\S+$/.test(value), 'Upload a PNG, JPEG, or WebP image');
export const businessDaySchema = z.object({
  open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  closed: z.boolean().optional(),
});
// A fixed week, not an open record, so a huge payload cannot expand into an unbounded map.
export const businessHoursSchema = z.strictObject({
  Monday: businessDaySchema,
  Tuesday: businessDaySchema,
  Wednesday: businessDaySchema,
  Thursday: businessDaySchema,
  Friday: businessDaySchema,
  Saturday: businessDaySchema,
  Sunday: businessDaySchema,
});
export const restaurantProfileSchema = z.object({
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
export const menuCategorySchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional(),
  isAvailable: z.boolean().default(true),
  displayOrder: z.number().int().min(0).max(10_000).default(0),
});
export const selectionGroupSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    minSelections: z.number().int().min(0).max(20).default(0),
    maxSelections: z.number().int().min(1).max(20).default(1),
    isRequired: z.boolean().default(false),
    options: z.array(z.object({ name: z.string().trim().min(1).max(80), priceCents: z.number().int().min(0).max(100_000), isAvailable: z.boolean().default(true) })).min(1).max(30),
  })
  .superRefine((value, context) => {
    if (value.maxSelections < value.minSelections) context.addIssue({ code: 'custom', message: 'Maximum selections must be at least the minimum selections' });
    if (value.isRequired && value.minSelections === 0) context.addIssue({ code: 'custom', message: 'Required groups must require at least one selection' });
    // Customers only see available options, so a group that needs more than that can never be completed.
    const availableOptions = value.options.filter((option) => option.isAvailable).length;
    if (value.minSelections > availableOptions) {
      context.addIssue({
        code: 'custom',
        message: `“${value.name}” needs ${value.minSelections} available option${value.minSelections === 1 ? '' : 's'} but has ${availableOptions}. Mark more options available or lower the minimum.`,
      });
    }
  });
export const menuDiscountSchema = z
  .object({
    discountType: z.enum(['PERCENTAGE', 'FIXED_AMOUNT']),
    value: z.number().int().positive().max(100_000),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime().nullable().optional(),
    isActive: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (value.discountType === 'PERCENTAGE' && value.value > 100) context.addIssue({ code: 'custom', message: 'Percentage discounts cannot exceed 100%' });
    if (value.endsAt && new Date(value.endsAt) <= new Date(value.startsAt)) context.addIssue({ code: 'custom', message: 'Discount end must be after its start' });
  });
export const menuItemSchema = z.object({
  categoryId: z.uuid(),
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
}).superRefine((value, context) => {
  // A fixed discount at or above the price would quietly give the item away.
  if (value.discount?.discountType === 'FIXED_AMOUNT' && value.basePriceCents > 0 && value.discount.value >= value.basePriceCents) {
    context.addIssue({ code: 'custom', path: ['discount', 'value'], message: 'A fixed discount must be less than the item price' });
  }
});
export type MenuItemInput = z.infer<typeof menuItemSchema>;
export const menuItemAvailabilitySchema = z.object({ isAvailable: z.boolean() });
export const paymentMethodSchema = z.enum(['CASH', 'STRIPE']);
export const riderVerificationStatusSchema = z.enum(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']);
export const riderAvailabilitySchema = z.enum(['OFFLINE', 'ONLINE', 'ON_DELIVERY']);
export const riderVehicleSchema = z
  .object({
    vehicleType: z.enum(['SCOOTER', 'MOTORCYCLE']),
    plateNumber: z.string().trim().min(2).max(20).optional().nullable(),
    make: z.string({ error: (issue) => issue.input === undefined ? 'Vehicle make is required' : undefined }).trim().min(1, 'Vehicle make is required').max(60),
    model: z.string({ error: (issue) => issue.input === undefined ? 'Vehicle model is required' : undefined }).trim().min(1, 'Vehicle model is required').max(60),
    colour: z.string({ error: (issue) => issue.input === undefined ? 'Vehicle colour is required' : undefined }).trim().min(1, 'Vehicle colour is required').max(40),
    capacityKg: z.number({ error: (issue) => issue.input === undefined ? 'Vehicle carrying capacity is required' : undefined }).positive('Vehicle carrying capacity must be greater than zero').max(5_000),
    isActive: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (!value.plateNumber) {
      context.addIssue({ code: 'custom', path: ['plateNumber'], message: 'A vehicle registration number is required' });
    }
  });
export const riderProfileUpdateSchema = z.object({
  emergencyContactName: z.string({ error: (issue) => issue.input === undefined ? 'Emergency contact name is required' : undefined }).trim().min(2, 'Emergency contact name is required').max(100),
  emergencyContactPhone: z.string({ error: (issue) => issue.input === undefined ? 'Emergency contact phone is required' : undefined }).trim().min(5, 'Emergency contact phone is required').max(30),
});
export const coordinateSchema = z.number().finite();
export const riderLocationSchema = z.object({
  latitude: coordinateSchema.min(-90).max(90),
  longitude: coordinateSchema.min(-180).max(180),
  accuracyMeters: z.number().finite().min(0).max(100_000).nullable().optional(),
  headingDegrees: z.number().finite().min(0).max(360).nullable().optional(),
  speedMps: z.number().finite().min(0).max(1_000).nullable().optional(),
});
export const riderDocumentImageSchema = z
  .string()
  .max(1_500_000)
  .refine(isImageDataUrl, 'Upload a PNG, JPEG, or WebP image');
// Rejects impossible calendar dates such as 2026-02-30, which PostgreSQL would refuse.
export const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, 'Enter a valid date');
export const riderVerificationSubmissionSchema = z.object({
  documents: z.array(z.object({
    documentType: z.enum(['NATIONAL_ID', 'DRIVING_LICENSE', 'VEHICLE_REGISTRATION', 'INSURANCE']),
    documentUrl: riderDocumentImageSchema,
    expiresAt: calendarDateSchema.nullable().optional(),
  })).min(1).max(4),
}).superRefine((value, context) => {
  const types = value.documents.map((document) => document.documentType);
  if (new Set(types).size !== types.length) context.addIssue({ code: 'custom', message: 'Each document type can be uploaded once.' });
  for (const [index, document] of value.documents.entries()) {
    const error = riderDocumentExpiryError(document);
    if (error) context.addIssue({ code: 'custom', path: ['documents', index, 'expiresAt'], message: error });
  }
});
export const riderVerificationReviewSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
  note: z.string().trim().min(2).max(500).optional(),
});
export const riderVerificationCancellationSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export const riderPayoutStatusSchema = z.enum(['PENDING', 'APPROVED', 'PAID', 'VOID']);
export const riderPayoutPolicySchema = z.object({
  baseCents: z.number().int().min(0).max(1_000_000),
  percentage: z.number().finite().min(0).max(100),
});
export const riderPayoutUpdateSchema = z.object({
  status: z.enum(['APPROVED', 'PAID', 'VOID']),
  reference: z.string().trim().min(1).max(180).optional(),
  note: z.string().trim().min(1).max(500).optional(),
});
export const riderPayoutQueueQuerySchema = z.object({
  status: riderPayoutStatusSchema.optional(),
  riderUserId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(250).default(100),
});
export const supportTicketStatusSchema = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
export const supportTicketPrioritySchema = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
export const createSupportTicketSchema = z.object({
  orderId: z.uuid().optional(),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(1).max(4_000),
});
export const supportTicketMessageSchema = z.object({ message: z.string().trim().min(1).max(4_000) });
export const supportTicketUpdateSchema = z.object({
  status: supportTicketStatusSchema.optional(),
  priority: supportTicketPrioritySchema.optional(),
  assignedAuthorityUserId: z.uuid().nullable().optional(),
});
export const supportTicketQueueQuerySchema = z.object({
  status: supportTicketStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const deliveryCompletionSchema = z.object({
  proofImageUrl: riderDocumentImageSchema,
  recipientName: z.string().trim().min(2).max(100).optional(),
  note: z.string().trim().max(500).optional(),
  location: riderLocationSchema.optional(),
});
export const checkoutSchema = z.object({
  items: z.array(z.object({
    menuItemId: z.uuid(),
    quantity: z.number().int().min(1).max(50),
    variationOptionIds: z.array(z.uuid()).max(30).default([]),
    addOnIds: z.array(z.uuid()).max(30).default([]),
  })).min(1).max(30),
  couponCode: z.string().trim().toUpperCase().max(40).optional(),
  addressId: z.uuid(),
  paymentMethod: paymentMethodSchema.default('CASH'),
});
export const restaurantOrderActionSchema = z.object({
  action: z.enum(['ACCEPT', 'REJECT', 'PREPARE', 'READY', 'CANCEL', 'APPROVE_CANCELLATION', 'DECLINE_CANCELLATION']),
  note: z.string().trim().max(300).optional(),
}).superRefine((value, context) => {
  // The customer sees this reason, so an accepted order cannot be cancelled without one.
  if (value.action === 'CANCEL' && (value.note || '').length < 3) {
    context.addIssue({ code: 'custom', path: ['note'], message: 'Tell the customer why the order is cancelled' });
  }
  if (value.action === 'DECLINE_CANCELLATION' && (value.note || '').length < 3) {
    context.addIssue({ code: 'custom', path: ['note'], message: 'Tell the customer why the order cannot be cancelled' });
  }
});
export const customerOrderCancellationSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
// The restaurant decides on a request, so it needs to know why the customer is asking.
export const customerCancellationRequestSchema = z.object({
  reason: z.string().trim().min(3, 'Tell the restaurant why you want to cancel').max(300),
});
export const riderReleaseSchema = z.object({
  reason: z.string().trim().min(3, 'Tell operations why you are releasing this delivery').max(300),
});
export const restaurantStatusUpdateSchema = z.object({ status: restaurantStatusSchema });

/** Card payments that still hold money and must be refunded when the order is cancelled. */
export function isRefundableCardPayment(order: { payment_method: string; payment_status: string; total_cents: number | string }) {
  return order.payment_method === 'STRIPE'
    && (order.payment_status === 'PAID' || order.payment_status === 'PARTIALLY_REFUNDED')
    && Number(order.total_cents) > 0;
}

// Orders a kitchen may cook and a rider may carry: cash, or a card payment that was not
// fully refunded. Used with the `o` alias for orders.
export const dispatchablePaymentSql = `(o.payment_method <> 'STRIPE' OR o.payment_status IN ('PAID','PARTIALLY_REFUNDED'))`;
export type CheckoutLine = z.infer<typeof checkoutSchema>['items'][number];
export class OrderValidationError extends Error {}

export async function ensureDeliveryAddressCoordinates(addressId: string, userId: string): Promise<Coordinates> {
  const address = (
    await pool.query<{
      line1: string;
      line2: string | null;
      city: string;
      state: string | null;
      postal_code: string;
      country: string;
      latitude: number | null;
      longitude: number | null;
    }>(
      `SELECT line1, line2, city, state, postal_code, country, latitude, longitude
       FROM addresses WHERE id=$1 AND user_id=$2`,
      [addressId, userId],
    )
  ).rows[0];
  if (!address) throw new OrderValidationError('Choose one of your saved delivery addresses before checkout.');
  const existing = validCoordinates(address.latitude, address.longitude);
  if (existing) return existing;

  const place = await geocodeAddress(savedAddressSearchText({
    line1: address.line1,
    line2: address.line2,
    city: address.city,
    state: address.state,
    postalCode: address.postal_code,
    country: address.country,
  }), { country: address.country });
  const coordinates = validCoordinates(place.geometry.location.lat, place.geometry.location.lng);
  if (!coordinates) throw new OrderValidationError('The delivery address does not have valid map coordinates.');
  await pool.query(
    `UPDATE addresses SET latitude=$3, longitude=$4
     WHERE id=$1 AND user_id=$2
       AND line1=$5 AND line2 IS NOT DISTINCT FROM $6 AND city=$7
       AND state IS NOT DISTINCT FROM $8 AND postal_code=$9 AND country=$10
       AND (latitude IS NULL OR longitude IS NULL OR latitude < -90 OR latitude > 90 OR longitude < -180 OR longitude > 180)`,
    [addressId, userId, coordinates.latitude, coordinates.longitude, address.line1, address.line2, address.city, address.state, address.postal_code, address.country],
  );
  const saved = (
    await pool.query<{ latitude: number | null; longitude: number | null }>(
      'SELECT latitude, longitude FROM addresses WHERE id=$1 AND user_id=$2',
      [addressId, userId],
    )
  ).rows[0];
  const current = saved && validCoordinates(saved.latitude, saved.longitude);
  if (!current) throw new OrderValidationError('The delivery address could not be located. Update the address pin and try again.');
  return current;
}

export async function ensureRestaurantCoordinates(menuItemId: string) {
  const restaurant = (
    await pool.query<{
      restaurantId: string;
      address: string | null;
      city: string;
      latitude: number | null;
      longitude: number | null;
    }>(
      `SELECT r.id AS "restaurantId", r.address, r.city, r.latitude, r.longitude
       FROM menu_items i JOIN restaurants r ON r.id=i.restaurant_id WHERE i.id=$1`,
      [menuItemId],
    )
  ).rows[0];
  if (!restaurant) throw new OrderValidationError('One of the selected menu items is no longer available.');
  const existing = validCoordinates(restaurant.latitude, restaurant.longitude);
  if (existing) return { restaurantId: restaurant.restaurantId };
  if (!restaurant.address?.trim()) throw new OrderValidationError('This restaurant has no delivery location yet. Ask the restaurant to update its address.');

  const geocoded = await geocodeRestaurantAddress(restaurant.address, restaurant.city);
  await pool.query(
    `UPDATE restaurants SET latitude=$2, longitude=$3
     WHERE id=$1 AND address IS NOT DISTINCT FROM $4 AND city=$5
       AND (latitude IS NULL OR longitude IS NULL OR latitude < -90 OR latitude > 90 OR longitude < -180 OR longitude > 180)`,
    [restaurant.restaurantId, geocoded.latitude, geocoded.longitude, restaurant.address, restaurant.city],
  );
  const saved = (
    await pool.query<{ latitude: number | null; longitude: number | null }>(
      'SELECT latitude, longitude FROM restaurants WHERE id=$1',
      [restaurant.restaurantId],
    )
  ).rows[0];
  const current = saved && validCoordinates(saved.latitude, saved.longitude);
  if (!current) throw new OrderValidationError('The restaurant location changed during checkout. Please try again.');
  return { restaurantId: restaurant.restaurantId };
}

export const loyaltyPointsPerReward = 60;
export const loyaltyRewardValueCents = 200;
export const configuredRiderEarningBaseCents = Number(process.env.RIDER_EARNING_BASE_CENTS);
export const configuredRiderEarningPercent = Number(process.env.RIDER_EARNING_PERCENT);
export const defaultRiderEarningBaseCents = Number.isFinite(configuredRiderEarningBaseCents)
  ? Math.max(0, Math.round(configuredRiderEarningBaseCents))
  : 300;
export const defaultRiderEarningPercent = Number.isFinite(configuredRiderEarningPercent)
  ? Math.round(Math.min(100, Math.max(0, configuredRiderEarningPercent)) * 100) / 100
  : 10;
export type LoyaltyRewardCoupon = {
  code: string;
  thresholdPoints: number;
  valueCents: number;
  issuedAt: Date;
};

export async function ensureLoyaltyRewardCoupons(client: PoolClient, userId: string) {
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

export async function ownedRestaurantId(userId: string, requestedRestaurantId?: string) {
  if (requestedRestaurantId) {
    return (await pool.query<{ id: string }>('SELECT id FROM restaurants WHERE id=$1 AND owner_user_id=$2', [requestedRestaurantId, userId])).rows[0]?.id;
  }
  return (await pool.query<{ id: string }>('SELECT id FROM restaurants WHERE owner_user_id=$1 ORDER BY created_at', [userId])).rows[0]?.id;
}

export async function isRider(userId: string) {
  return Boolean((await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='RIDER'", [userId])).rowCount);
}

export async function isAdmin(userId: string) {
  return Boolean((await pool.query("SELECT 1 FROM users WHERE id=$1 AND (is_authority_admin=true OR role='ADMIN')", [userId])).rowCount);
}

export type RiderPayoutPolicyRecord = {
  baseCents: number;
  percentage: number | string;
  updatedAt: Date;
  updatedByUserId: string | null;
};

export type RiderPayoutPolicy = {
  baseCents: number;
  percentage: number;
  updatedAt: Date;
  updatedByUserId: string | null;
};

export function formatRiderPayoutPolicy(policy: RiderPayoutPolicyRecord): RiderPayoutPolicy {
  return {
    baseCents: Number(policy.baseCents),
    percentage: Number(policy.percentage),
    updatedAt: policy.updatedAt,
    updatedByUserId: policy.updatedByUserId,
  };
}

// The environment values are retained strictly as first-run defaults. Once an
// authority user saves a policy, the database becomes the source of truth.
export async function riderPayoutPolicy(client?: PoolClient): Promise<RiderPayoutPolicy> {
  const database = client || pool;
  await database.query(
    `INSERT INTO rider_payout_policy(singleton, base_cents, percentage)
     VALUES(true, $1, $2)
     ON CONFLICT (singleton) DO NOTHING`,
    [defaultRiderEarningBaseCents, defaultRiderEarningPercent],
  );
  const result = await database.query<RiderPayoutPolicyRecord>(
    `SELECT base_cents AS "baseCents", percentage, updated_at AS "updatedAt",
            updated_by_user_id AS "updatedByUserId"
     FROM rider_payout_policy WHERE singleton=true`,
  );
  const policy = result.rows[0];
  if (!policy) throw new Error('Rider payout policy could not be loaded');
  return formatRiderPayoutPolicy(policy);
}

export type RiderVehicleRecord = {
  vehicleType: 'SCOOTER' | 'MOTORCYCLE';
  plateNumber: string | null;
  make: string | null;
  model: string | null;
  colour: string | null;
  capacityKg: number | string | null;
};

export type RiderVehicleMutationRecord = RiderVehicleRecord & {
  id: string;
  isActive: boolean;
};

export type RiderProfileRecord = {
  userId: string;
  verificationStatus: 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  availabilityStatus: 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  currentLatitude: number | null;
  currentLongitude: number | null;
  currentLocationAccuracyMeters: number | null;
  currentLocationAt: string | null;
  verificationSubmittedAt: string | null;
  verifiedAt: string | null;
  verificationNote: string | null;
  activeVehicle: RiderVehicleRecord | null;
};

export async function ensureRiderProfile(userId: string) {
  await pool.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
}

export async function resetRiderVerification(client: PoolClient, userId: string, note: string, status: 'DRAFT' | 'REJECTED' = 'DRAFT') {
  await client.query(
    `UPDATE rider_profiles SET verification_status=$2, availability_status='OFFLINE',
                               verification_submitted_at=NULL, verified_at=NULL, verified_by_user_id=NULL,
                               verification_note=$3, updated_at=now()
     WHERE user_id=$1`,
    [userId, status, note],
  );
}

export async function riderProfile(userId: string) {
  await ensureRiderProfile(userId);
  return (
    await pool.query<RiderProfileRecord>(
      `SELECT rp.user_id AS "userId", rp.verification_status AS "verificationStatus", rp.availability_status AS "availabilityStatus",
              rp.emergency_contact_name AS "emergencyContactName", rp.emergency_contact_phone AS "emergencyContactPhone",
              rp.current_latitude AS "currentLatitude", rp.current_longitude AS "currentLongitude",
              rp.current_location_accuracy_meters AS "currentLocationAccuracyMeters", rp.current_location_at AS "currentLocationAt",
              rp.verification_submitted_at AS "verificationSubmittedAt", rp.verified_at AS "verifiedAt", rp.verification_note AS "verificationNote",
              active_vehicle.vehicle AS "activeVehicle"
       FROM rider_profiles rp
       LEFT JOIN LATERAL (
         SELECT json_build_object('id', rv.id, 'vehicleType', rv.vehicle_type, 'plateNumber', rv.plate_number,
                                  'make', rv.make, 'model', rv.model, 'colour', rv.colour, 'capacityKg', rv.capacity_kg,
                                  'isActive', rv.is_active, 'updatedAt', rv.updated_at) AS vehicle
         FROM rider_vehicles rv WHERE rv.rider_user_id=rp.user_id AND rv.is_active=true AND rv.vehicle_type IN ('SCOOTER','MOTORCYCLE')
         ORDER BY rv.updated_at DESC LIMIT 1
       ) active_vehicle ON true
       WHERE rp.user_id=$1`,
      [userId],
    )
  ).rows[0];
}

export async function lockRiderVerificationProfile(client: PoolClient, userId: string) {
  return (
    await client.query<Pick<RiderProfileRecord, 'verificationStatus' | 'emergencyContactName' | 'emergencyContactPhone' | 'activeVehicle'>>(
      `SELECT rp.verification_status AS "verificationStatus", rp.emergency_contact_name AS "emergencyContactName",
              rp.emergency_contact_phone AS "emergencyContactPhone", active_vehicle.vehicle AS "activeVehicle"
       FROM rider_profiles rp
       LEFT JOIN LATERAL (
         SELECT json_build_object('id', rv.id, 'vehicleType', rv.vehicle_type, 'plateNumber', rv.plate_number,
                                  'make', rv.make, 'model', rv.model, 'colour', rv.colour, 'capacityKg', rv.capacity_kg,
                                  'isActive', rv.is_active, 'updatedAt', rv.updated_at) AS vehicle
         FROM rider_vehicles rv WHERE rv.rider_user_id=rp.user_id AND rv.is_active=true AND rv.vehicle_type IN ('SCOOTER','MOTORCYCLE')
         ORDER BY rv.updated_at DESC LIMIT 1
       ) active_vehicle ON true
       WHERE rp.user_id=$1
       FOR UPDATE OF rp`,
      [userId],
    )
  ).rows[0];
}

export function hasActiveVehicleDetailsChanged(vehicle: RiderVehicleMutationRecord, body: z.infer<typeof riderVehicleSchema>) {
  return vehicle.vehicleType !== body.vehicleType
    || (vehicle.plateNumber || null) !== (body.plateNumber || null)
    || vehicle.make !== body.make
    || vehicle.model !== body.model
    || vehicle.colour !== body.colour
    || !Number.isFinite(Number(vehicle.capacityKg))
    || Number(vehicle.capacityKg) !== body.capacityKg;
}

export function riderVerificationPrerequisiteError(profile: Pick<RiderProfileRecord, 'activeVehicle' | 'emergencyContactName' | 'emergencyContactPhone'>) {
  const missing: string[] = [];
  const vehicle = profile.activeVehicle;

  if (!vehicle) {
    missing.push('an active delivery vehicle');
  } else {
    if (vehicle.vehicleType !== 'SCOOTER' && vehicle.vehicleType !== 'MOTORCYCLE') missing.push('a scooter or motorcycle');
    if (!vehicle.plateNumber?.trim()) missing.push('vehicle registration number');
    if (!vehicle.make?.trim()) missing.push('vehicle make');
    if (!vehicle.model?.trim()) missing.push('vehicle model');
    if (!vehicle.colour?.trim()) missing.push('vehicle colour');
    if (!Number.isFinite(Number(vehicle.capacityKg)) || Number(vehicle.capacityKg) <= 0) missing.push('vehicle carrying capacity');
  }

  if (!profile.emergencyContactName?.trim()) missing.push('emergency contact name');
  if (!profile.emergencyContactPhone?.trim()) missing.push('emergency contact phone');

  return missing.length
    ? `Complete the following before rider verification can be submitted or approved: ${missing.join(', ')}.`
    : undefined;
}

export function riderEligibilityError(profile: RiderProfileRecord) {
  const prerequisiteError = riderVerificationPrerequisiteError(profile);
  if (prerequisiteError) return prerequisiteError;
  if (profile.verificationStatus !== 'APPROVED') {
    return profile.verificationStatus === 'PENDING'
      ? 'Your verification is under review. You cannot go online yet.'
      : 'Complete rider verification and obtain approval before going online.';
  }
  return undefined;
}

export const riderSuspendedError = 'Your rider account is suspended. Contact Mahbub operations to restore access.';

export function mapsDirectionsUrl(origin: string, destination: string, waypoint?: string) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('origin', origin);
  url.searchParams.set('destination', destination);
  url.searchParams.set('travelmode', 'driving');
  if (waypoint) url.searchParams.set('waypoints', waypoint);
  return url.toString();
}

// Restaurant locations and phone numbers are public storefront details, so riders get
// them before pickup to plan the trip and reach the kitchen.
export const riderOrderSelect = `o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents",
  o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
  r.name AS "restaurantName", r.address AS "restaurantAddress", r.city AS "restaurantCity", r.phone AS "restaurantPhone",
  r.latitude AS "restaurantLatitude", r.longitude AS "restaurantLongitude",
  customer.full_name AS "customerName",
  COALESCE(NULLIF(o.delivery_address->>'phone', ''), customer.phone) AS "customerPhone",
  COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
            FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items`;

// Every online rider can see the dispatch queue, so it only shows the delivery area.
// The customer's name, phone and street address are released after pickup (riderOrderSelect).
export const availableRiderOrderSelect = `o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents",
  CASE WHEN o.delivery_address IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object(
    'city', o.delivery_address->>'city', 'state', o.delivery_address->>'state',
    'postalCode', o.delivery_address->>'postalCode', 'country', o.delivery_address->>'country')) END AS "deliveryAddress",
  o.created_at AS "createdAt", o.updated_at AS "updatedAt",
  r.name AS "restaurantName", r.address AS "restaurantAddress", r.city AS "restaurantCity", r.phone AS "restaurantPhone",
  r.latitude AS "restaurantLatitude", r.longitude AS "restaurantLongitude",
  NULL::text AS "customerName", NULL::text AS "customerPhone",
  COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
            FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items`;

/** READY orders a rider may claim. Riders never see orders they placed themselves. */
export async function availableRiderOrders(riderUserId: string) {
  return (
    await pool.query(
      `SELECT ${availableRiderOrderSelect}
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.status='READY' AND o.rider_user_id IS NULL
         AND ${dispatchablePaymentSql}
         AND o.user_id <> $1
       ORDER BY o.updated_at ASC
       LIMIT 100`,
      [riderUserId],
    )
  ).rows;
}

export async function activeRiderOrders(userId: string) {
  return (
    await pool.query(
      `SELECT ${riderOrderSelect}
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       JOIN users customer ON customer.id=o.user_id
       WHERE o.rider_user_id=$1 AND o.status='PICKED_UP'
       ORDER BY o.updated_at ASC`,
      [userId],
    )
  ).rows;
}

export type OrderEventKind = 'CANCELLATION_REQUESTED' | 'CANCELLATION_WITHDRAWN' | 'CANCELLATION_DECLINED';

/** `kind` marks a timeline entry that does not change the status, such as a cancellation request. */
export async function addOrderStatusEvent(client: PoolClient, orderId: string, status: string, actorUserId?: string, note?: string, kind?: OrderEventKind) {
  await client.query(
    'INSERT INTO order_status_events(order_id, status, actor_user_id, note, kind) VALUES($1,$2,$3,$4,$5)',
    [orderId, status, actorUserId || null, note || null, kind || null],
  );
}

// The customer's cancellation request on an order (alias `o`), or null when there is none.
export const cancellationRequestJsonSql = `CASE WHEN o.cancellation_request_status IS NULL THEN NULL ELSE json_build_object(
  'status', o.cancellation_request_status, 'reason', o.cancellation_request_reason,
  'requestedAt', o.cancellation_requested_at, 'respondedAt', o.cancellation_responded_at,
  'responseNote', o.cancellation_response_note) END`;

/** Adds the customer cancellation policy result for an order row selected with camelCase aliases. */
export function withCustomerCancellation<T extends {
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  totalCents: number | string;
  riderUserId?: string | null;
  cancellationRequest?: { status?: string | null } | null;
}>(order: T) {
  return {
    ...order,
    cancellation: customerCancellationFor({
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      totalCents: order.totalCents,
      riderUserId: order.riderUserId,
      cancellationRequestStatus: order.cancellationRequest?.status,
    }),
  };
}

// Some failures (for example an SMTP AggregateError when both IPv4 and IPv6 connections are
// refused) have an empty message, so fall back to the inner errors or the error code.
export function describeError(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback;
  if (error.message) return error.message;
  const inner = error instanceof AggregateError ? error.errors.map((item) => (item instanceof Error ? item.message : '')).filter(Boolean).join('; ') : '';
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  return inner || code || fallback;
}

export async function expireStalePendingOrders() {
  const result = await tx(async (client) => {
    const notificationIds: string[] = [];
    const refundOrderIds: string[] = [];
    const unpaidCheckoutMinutes = Math.min(180, Math.max(30, Number(process.env.STRIPE_CHECKOUT_EXPIRES_MINUTES) || 30))
      + stripeCheckoutGraceMinutes;
    const unpaid = await client.query<{ id: string }>(
      `UPDATE orders
       SET status='CANCELLED', updated_at=now()
       WHERE payment_method='STRIPE'
         AND payment_status='UNPAID'
         AND status='PENDING'
         AND created_at <= now() - ($1::numeric * interval '1 minute')
       RETURNING id`,
      [unpaidCheckoutMinutes],
    );
    for (const order of unpaid.rows) {
      await restoreLoyaltyRewardForOrder(client, order.id);
      await addOrderStatusEvent(client, order.id, 'CANCELLED', undefined, 'Stripe checkout expired before payment was completed.');
      const notificationId = await queueOrderNotification(
        client,
        order.id,
        'ORDER_CANCELLED',
        undefined,
        'Stripe checkout expired before payment was completed.',
      );
      if (notificationId) notificationIds.push(notificationId);
    }
    // A card payment for an order the restaurant never answered is refunded, not kept.
    // Card orders count from the moment they were paid, because the restaurant only sees
    // them from then on. A RM0 order has nothing to refund.
    const expired = await client.query<{ id: string; payment_status: string }>(
      `UPDATE orders
       SET status='CANCELLED',
           payment_status=CASE
             WHEN payment_method='STRIPE' AND payment_status IN ('PAID','PARTIALLY_REFUNDED') AND total_cents > 0 THEN 'REFUND_PENDING'
             ELSE payment_status
           END,
           updated_at=now()
       WHERE status='PENDING'
         AND (payment_method <> 'STRIPE' OR payment_status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED'))
         AND COALESCE(paid_at, created_at) <= now() - ($1::numeric * interval '1 hour')
       RETURNING id, payment_status`,
      [pendingOrderExpiryHours],
    );
    for (const order of expired.rows) {
      await restoreLoyaltyRewardForOrder(client, order.id);
      await addOrderStatusEvent(
        client,
        order.id,
        'CANCELLED',
        undefined,
        `Automatically cancelled because the restaurant did not respond within ${pendingOrderExpiryHours} hour${pendingOrderExpiryHours === 1 ? '' : 's'}.`,
      );
      const notificationId = await queueOrderNotification(client, order.id, 'ORDER_CANCELLED');
      if (notificationId) notificationIds.push(notificationId);
      if (order.payment_status === 'REFUND_PENDING') refundOrderIds.push(order.id);
    }
    return { count: (unpaid.rowCount || 0) + (expired.rowCount || 0), notificationIds, refundOrderIds };
  });
  dispatchNotificationsInBackground(result.notificationIds);
  for (const orderId of result.refundOrderIds) void refundStripeOrder(orderId);
  return result.count;
}

let lastPendingSweepStartedAt = 0;
let pendingSweepInFlight: Promise<number> | null = null;

/**
 * Order lists call this so they never show an order long past its expiry, without every
 * poll from every open kitchen or customer tab running the global sweep. The 15-minute job
 * in server.ts calls expireStalePendingOrders directly. A failed sweep is logged rather than
 * failing the read that triggered it.
 */
export async function expireStalePendingOrdersIfDue(minIntervalMs = 30_000) {
  if (pendingSweepInFlight) return pendingSweepInFlight;
  if (Date.now() - lastPendingSweepStartedAt < minIntervalMs) return 0;
  lastPendingSweepStartedAt = Date.now();
  pendingSweepInFlight = expireStalePendingOrders()
    .catch((error) => {
      console.error(JSON.stringify({ level: 'error', event: 'pending_order_sweep_failed', error: describeError(error, 'Unknown error') }));
      return 0;
    })
    .finally(() => {
      pendingSweepInFlight = null;
    });
  return pendingSweepInFlight;
}

/** True when a pending order is past the window in which the restaurant may still accept it. */
export function isPastAcceptanceWindow(order: { created_at: Date | string; paid_at: Date | string | null }, now = Date.now()) {
  const startedAt = new Date(order.paid_at || order.created_at).getTime();
  return Number.isFinite(startedAt) && now - startedAt >= pendingOrderExpiryHours * 60 * 60 * 1000;
}

export type NotificationType = 'ORDER_PLACED' | 'ORDER_ACCEPTED' | 'RIDER_ASSIGNED' | 'DELIVERED' | 'ORDER_CANCELLED' | 'CANCELLATION_DECLINED' | 'PROMOTION';
export type NotificationCategory = 'ORDER_UPDATE' | 'PROMOTION' | 'OPERATIONAL';

export const notificationCategoryFor: Record<NotificationType, NotificationCategory> = {
  ORDER_PLACED: 'ORDER_UPDATE',
  ORDER_ACCEPTED: 'ORDER_UPDATE',
  RIDER_ASSIGNED: 'ORDER_UPDATE',
  DELIVERED: 'ORDER_UPDATE',
  ORDER_CANCELLED: 'ORDER_UPDATE',
  CANCELLATION_DECLINED: 'ORDER_UPDATE',
  PROMOTION: 'PROMOTION',
};

export async function queueUserNotification(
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
    phone_verified_at: Date | null;
    push_enabled: boolean;
    realtime_enabled: boolean;
    order_updates_enabled: boolean;
    promotions_enabled: boolean;
    operational_alerts_enabled: boolean;
  }>(
    `SELECT p.email_enabled, p.sms_enabled, u.phone, u.phone_verified_at, p.push_enabled, p.realtime_enabled,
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
    { name: 'SMS', enabled: categoryEnabled && preferences.sms_enabled && Boolean(preferences.phone) && Boolean(preferences.phone_verified_at), status: 'QUEUED' },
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

export async function dispatchNotificationEmail(notificationId: string) {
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
      [notificationId, describeError(error, 'Email delivery failed')],
    );
  }
}

export async function dispatchNotificationSms(notificationId: string) {
  const record = (
    await pool.query<{ phone: string; title: string; message: string }>(
      `SELECT u.phone, n.title, n.message
       FROM notifications n JOIN users u ON u.id=n.user_id
       JOIN notification_deliveries d ON d.notification_id=n.id
       WHERE n.id=$1 AND d.channel='SMS' AND d.status='QUEUED' AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL`,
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
      [notificationId, describeError(error, 'WhatsApp delivery failed')],
    );
  }
}

export async function dispatchNotification(notificationId: string) {
  await Promise.allSettled([
    dispatchNotificationEmail(notificationId),
    dispatchNotificationSms(notificationId),
  ]);
}

// Broadcasts (promotions, expiry sweeps) can produce many notifications at once. A few
// workers send them in turn so a large audience cannot exhaust the database pool or
// open hundreds of SMTP and WhatsApp connections at the same moment.
export function dispatchNotificationsInBackground(notificationIds: string[], concurrency = 4) {
  if (!notificationIds.length) return;
  const queue = [...notificationIds];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) await dispatchNotification(id);
  };
  void Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

export async function restoreLoyaltyRewardForOrder(client: PoolClient, orderId: string) {
  await client.query(
    'UPDATE loyalty_reward_coupons SET redeemed_order_id=NULL, redeemed_at=NULL WHERE redeemed_order_id=$1',
    [orderId],
  );
  await client.query('DELETE FROM coupon_redemptions WHERE order_id=$1', [orderId]);
}

/**
 * Sends the refund for an order already marked REFUND_PENDING. The order is marked
 * REFUNDED only after Stripe accepts the refund; failures stay pending and are retried
 * by retryPendingStripeRefunds. Never throws, so it is safe to call without awaiting.
 */
export async function refundStripeOrder(orderId: string) {
  try {
    const order = (
      await pool.query<{ id: string; stripe_payment_intent_id: string | null; stripe_checkout_session_id: string | null }>(
        `SELECT id, stripe_payment_intent_id, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND payment_method='STRIPE' AND payment_status='REFUND_PENDING'`,
        [orderId],
      )
    ).rows[0];
    if (!order) return;
    const refund = await refundCheckoutPayment({
      orderId: order.id,
      paymentIntentId: order.stripe_payment_intent_id,
      checkoutSessionId: order.stripe_checkout_session_id,
    });
    await pool.query(
      `UPDATE orders SET payment_status='REFUNDED', stripe_refund_id=$2, refunded_at=now(), updated_at=now()
       WHERE id=$1 AND payment_status='REFUND_PENDING'`,
      [order.id, refund.id],
    );
    console.info(JSON.stringify({ level: 'info', event: 'stripe_refund_created', orderId: order.id, refundId: refund.id }));
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', event: 'stripe_refund_failed', orderId, error: describeError(error, 'Unknown error') }));
    // Move the order to the back of the retry queue, so one refund that keeps failing
    // cannot hold up the others (the job retries the oldest 50 at a time).
    await pool
      .query(`UPDATE orders SET updated_at=now() WHERE id=$1 AND payment_status='REFUND_PENDING'`, [orderId])
      .catch(() => undefined);
  }
}

export async function retryPendingStripeRefunds() {
  if (!isStripeConfigured()) return 0;
  const pending = await pool.query<{ id: string }>(
    `SELECT id FROM orders WHERE payment_method='STRIPE' AND payment_status='REFUND_PENDING'
     ORDER BY updated_at ASC LIMIT 50`,
  );
  for (const order of pending.rows) await refundStripeOrder(order.id);
  return pending.rowCount || 0;
}

export type StripePaymentOutcome = { notificationId?: string; refundOrderId?: string };

export function completeStripePaymentOutcome(outcome: StripePaymentOutcome | undefined) {
  if (outcome?.notificationId) void dispatchNotification(outcome.notificationId);
  if (outcome?.refundOrderId) void refundStripeOrder(outcome.refundOrderId);
}

export async function fulfillPaidStripeOrder(orderId: string, sessionId: string, currency: string | null | undefined, paymentIntentId?: string | null, amountTotal?: number | null): Promise<StripePaymentOutcome> {
  return tx(async (client) => {
    const order = (
      await client.query<{ id: string; total_cents: number; payment_status: string; status: string; stripe_checkout_session_id: string | null }>(
        `SELECT id, total_cents, payment_status, status, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND payment_method='STRIPE' FOR UPDATE`,
        [orderId],
      )
    ).rows[0];
    if (!order) return {};
    const orderTotalCents = Number(order.total_cents);
    if (!Number.isInteger(orderTotalCents)) throw new StripeCheckoutMismatchError('Stripe payment amount does not match this order.');
    assertStripeCheckoutMatchesOrder({
      orderSessionId: order.stripe_checkout_session_id,
      sessionId,
      orderTotalCents,
      sessionAmountTotal: amountTotal,
      sessionCurrency: currency,
      expectedCurrency: stripeCurrency(),
    });
    // Already handled (PAID or refunding). Stripe retries and the success-page sync both land here.
    if (order.payment_status !== 'UNPAID') return {};
    if (order.status !== 'PENDING') {
      // The customer paid after the order was cancelled (for example by returning to the
      // Stripe tab after the cancel page ran). Keep the payment on record and refund it.
      await client.query(
        `UPDATE orders
         SET payment_status='REFUND_PENDING', paid_at=now(), stripe_payment_intent_id=COALESCE($2, stripe_payment_intent_id), updated_at=now()
         WHERE id=$1`,
        [order.id, paymentIntentId || null],
      );
      await addOrderStatusEvent(client, order.id, order.status, undefined, 'Stripe payment arrived after the order was cancelled. A refund has been started.');
      return { refundOrderId: order.id };
    }
    await client.query(
      `UPDATE orders
       SET payment_status='PAID', paid_at=now(), stripe_payment_intent_id=COALESCE($2, stripe_payment_intent_id), updated_at=now()
       WHERE id=$1`,
      [order.id, paymentIntentId || null],
    );
    await addOrderStatusEvent(client, order.id, 'PENDING', undefined, 'Stripe payment received.');
    return { notificationId: await queueOrderNotification(client, order.id, 'ORDER_PLACED') };
  });
}

export async function cancelUnpaidStripeOrder(orderId: string, note: string, sessionId?: string) {
  return tx(async (client) => {
    const current = (
      await client.query<{ id: string; stripe_checkout_session_id: string | null }>(
        `SELECT id, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'
         FOR UPDATE`,
        [orderId],
      )
    ).rows[0];
    if (!current) return undefined;
    if (sessionId && current.stripe_checkout_session_id && current.stripe_checkout_session_id !== sessionId) return undefined;
    await client.query(`UPDATE orders SET status='CANCELLED', updated_at=now() WHERE id=$1`, [current.id]);
    await restoreLoyaltyRewardForOrder(client, current.id);
    await addOrderStatusEvent(client, current.id, 'CANCELLED', undefined, note);
    return queueOrderNotification(client, current.id, 'ORDER_CANCELLED', undefined, note);
  });
}

/**
 * Closes an unpaid card checkout: the Stripe page is expired first, so it cannot be paid
 * after the order is cancelled. A checkout that turns out to be paid already is confirmed
 * instead and reported as 'paid'.
 */
export async function closeUnpaidCheckout(order: { id: string; stripe_checkout_session_id: string | null }, note: string) {
  if (order.stripe_checkout_session_id) {
    const session = await expireCheckoutSession(order.stripe_checkout_session_id);
    if (session && (session.payment_status === 'paid' || session.payment_status === 'no_payment_required')) {
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
      return 'paid' as const;
    }
  }
  const notificationId = await cancelUnpaidStripeOrder(order.id, note);
  if (notificationId) void dispatchNotification(notificationId);
  return notificationId ? ('cancelled' as const) : ('unchanged' as const);
}

/**
 * A customer has at most one open card checkout. Placing an order closes the others, so a
 * Stripe page left with the browser's Back button cannot be paid later, and the coupon or
 * loyalty reward it reserved can be used on the new order.
 */
export async function closeOpenCheckoutsForCustomer(userId: string) {
  // An order still waiting for its Stripe page (created a moment ago by another request) is left alone.
  const open = await pool.query<{ id: string; stripe_checkout_session_id: string | null }>(
    `SELECT id, stripe_checkout_session_id FROM orders
     WHERE user_id=$1 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'
       AND (stripe_checkout_session_id IS NOT NULL OR created_at < now() - interval '2 minutes')`,
    [userId],
  );
  for (const order of open.rows) {
    await closeUnpaidCheckout(order, 'You started a new order, so this unpaid card checkout was closed. You were not charged.');
  }
}

/**
 * Whether the customer can pay cash on delivery right now (see cashOrderPolicy.ts). Pass the
 * order transaction's client after locking the account row, so concurrent cash orders take turns.
 */
export async function loadCashOrderStanding(userId: string, client?: PoolClient) {
  const policy = cashOrderPolicy();
  const database = client || pool;
  const counts = (
    await database.query<{ cancellations: Array<Date | string> | null; active_orders: number }>(
      `SELECT
         (SELECT array_agg(customer_cancelled_at) FROM orders
          WHERE user_id=$1 AND payment_method='CASH' AND customer_cancelled_at > now() - ($2::numeric * interval '1 day')) AS cancellations,
         (SELECT COUNT(*)::int FROM orders
          WHERE user_id=$1 AND payment_method='CASH' AND status IN ('PENDING','CONFIRMED','PREPARING','READY','PICKED_UP')) AS active_orders`,
      [userId, policy.windowDays],
    )
  ).rows[0];
  return cashOrderStanding(
    { cancellations: (counts?.cancellations || []).map((at) => new Date(at)), activeOrders: Number(counts?.active_orders || 0) },
    policy,
  );
}

export function stripePaymentIntentId(value: unknown) {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') return value.id;
  return null;
}

export async function applyPaidCheckoutSession(session: {
  id: string;
  metadata?: Record<string, string> | null;
  client_reference_id?: string | null;
  payment_status?: string | null;
  amount_total?: number | null;
  currency?: string | null;
  payment_intent?: unknown;
}): Promise<StripePaymentOutcome | undefined> {
  const orderId = session.metadata?.orderId || session.client_reference_id;
  if (!orderId || (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required')) return undefined;
  return fulfillPaidStripeOrder(orderId, session.id, session.currency, stripePaymentIntentId(session.payment_intent), session.amount_total ?? null);
}

export async function handleStripeWebhook(req: Request, res: Response) {
  const signatureHeader = req.headers['stripe-signature'];
  const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!signature) return res.status(400).json({ error: 'Missing Stripe signature' });
  try {
    const event = constructStripeWebhookEvent(req.body, signature);
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as { id: string; metadata?: Record<string, string> | null; client_reference_id?: string | null; payment_status?: string | null; amount_total?: number | null; currency?: string | null; payment_intent?: unknown };
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
    }
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      const session = event.data.object as { id: string; metadata?: Record<string, string> | null; client_reference_id?: string | null };
      const orderId = session.metadata?.orderId || session.client_reference_id;
      if (orderId) {
        const notificationId = await cancelUnpaidStripeOrder(orderId, 'Stripe checkout was cancelled or expired.', session.id);
        if (notificationId) void dispatchNotification(notificationId);
      }
    }
    if (event.type === 'charge.refunded') {
      const refund = readChargeRefund(event.data.object);
      if (refund) {
        const matched = await recordExternalRefund(pool, refund);
        if (!matched) console.warn(JSON.stringify({ level: 'warn', event: 'stripe_refund_unmatched', chargeId: refund.chargeId, paymentIntentId: refund.paymentIntentId }));
      }
    }
    if (event.type.startsWith('charge.dispute.')) {
      const dispute = readDispute(event.data.object);
      if (dispute) {
        const matched = await recordExternalDispute(pool, dispute);
        if (!matched) console.warn(JSON.stringify({ level: 'warn', event: 'stripe_dispute_unmatched', disputeId: dispute.disputeId, status: dispute.status }));
      }
    }
    return res.json({ received: true });
  } catch (error) {
    if (error instanceof StripeSessionNotLinkedError) return res.status(500).json({ error: 'Stripe checkout session is not linked to the order yet.' });
    if (error instanceof OrderValidationError || error instanceof StripeCheckoutMismatchError) return res.status(400).json({ error: error.message });
    if (error instanceof StripeConfigError || (error instanceof Error && /signature/i.test(error.message))) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Stripe webhook failed', error);
    return res.status(500).json({ error: 'Stripe webhook failed' });
  }
}

export async function queueOrderNotification(client: PoolClient, orderId: string, type: NotificationType, actorUserId?: string, cancellationReason?: string) {
  const order = (
    await client.query<{ user_id: string; restaurant_id: string | null; rider_user_id: string | null; restaurant_name: string; actor_name: string | null; payment_status: string }>(
      `SELECT o.user_id, o.restaurant_id, o.rider_user_id, COALESCE(r.name, 'Your restaurant') AS restaurant_name,
              actor.full_name AS actor_name, o.payment_status
       FROM orders o
       LEFT JOIN restaurants r ON r.id=o.restaurant_id
       LEFT JOIN users actor ON actor.id=$2
       WHERE o.id=$1`,
      [orderId, actorUserId || null],
    )
  ).rows[0];
  if (!order) return undefined;
  const reviewTargets: ReviewTarget[] = [];
  if (order.restaurant_id) reviewTargets.push('RESTAURANT');
  if (order.rider_user_id) reviewTargets.push('RIDER');
  const deliveredReviewPrompt = reviewTargets.length === 2
    ? ' You can now rate both the restaurant and your rider.'
    : reviewTargets.length === 1
      ? ` You can now rate ${reviewTargets[0] === 'RESTAURANT' ? 'the restaurant' : 'your rider'}.`
      : '';
  const refundNotice = order.payment_status === 'REFUND_PENDING' ? ' Your card payment is being refunded in full.' : '';
  // Reasons come from kitchens and customers, so end them with punctuation before adding more text.
  const reason = cancellationReason?.trim()
    ? /[.!?]$/.test(cancellationReason.trim()) ? cancellationReason.trim() : `${cancellationReason.trim()}.`
    : '';
  const copy: Record<NotificationType, { title: string; message: string }> = {
    ORDER_PLACED: { title: 'Order placed', message: `Your order from ${order.restaurant_name} is in the queue. We’ll keep you posted.` },
    ORDER_ACCEPTED: { title: 'Order accepted', message: `${order.restaurant_name} accepted your order and the kitchen is getting started.` },
    RIDER_ASSIGNED: { title: 'Rider assigned', message: `${order.actor_name || 'A rider'} is on the way with your order from ${order.restaurant_name}.` },
    DELIVERED: { title: 'Order delivered', message: `Your order from ${order.restaurant_name} was delivered. Enjoy your meal!${deliveredReviewPrompt}` },
    ORDER_CANCELLED: {
      title: 'Order cancelled',
      message: reason
        ? `Your order from ${order.restaurant_name} was cancelled. ${reason}${refundNotice}`
        : `Your order from ${order.restaurant_name} was cancelled.${refundNotice} Please try another restaurant.`,
    },
    CANCELLATION_DECLINED: {
      title: 'Cancellation request declined',
      message: `${order.restaurant_name} could not cancel your order.${reason ? ` ${reason}` : ''} Your order is going ahead.`,
    },
    PROMOTION: { title: 'New promotion for you', message: 'A fresh Mahbub offer is waiting for your next meal.' },
  };
  return queueUserNotification(client, {
    userId: order.user_id,
    type,
    orderId,
    title: copy[type].title,
    message: copy[type].message,
    metadata: type === 'DELIVERED' ? { reviewTargets } : undefined,
  });
}

export type StoredMenuDiscount = {
  discount_type: 'PERCENTAGE' | 'FIXED_AMOUNT';
  value: number;
  starts_at: Date;
  ends_at: Date | null;
  is_active: boolean;
};

export function shouldNotifyPromotion(previous: StoredMenuDiscount | undefined, next: MenuItemInput['discount']) {
  if (!next?.isActive || (next.endsAt && new Date(next.endsAt) <= new Date())) return false;
  if (!previous) return true;
  return previous.discount_type !== next.discountType
    || Number(previous.value) !== next.value
    || previous.is_active !== next.isActive
    || previous.starts_at.getTime() !== new Date(next.startsAt).getTime()
    || (previous.ends_at?.getTime() ?? null) !== (next.endsAt ? new Date(next.endsAt).getTime() : null);
}

export async function queueRestaurantPromotionNotifications(
  client: PoolClient,
  input: { restaurantId: string; menuItemId: string; itemName: string; discount: NonNullable<MenuItemInput['discount']> },
): Promise<{ notificationIds: string[]; throttled: boolean }> {
  const restaurant = (
    await client.query<{ name: string }>('SELECT name FROM restaurants WHERE id=$1', [input.restaurantId])
  ).rows[0];
  if (!restaurant) return { notificationIds: [], throttled: false };
  // Claim this item's broadcast slot atomically. Editing the discount again, or pressing
  // "Notify customers" repeatedly, cannot message every customer more than once per window.
  const slot = await client.query(
    `UPDATE menu_items SET promotion_notified_at=now()
     WHERE id=$1 AND restaurant_id=$2
       AND (promotion_notified_at IS NULL OR promotion_notified_at <= now() - ($3::numeric * interval '1 hour'))
     RETURNING id`,
    [input.menuItemId, input.restaurantId, promotionNotifyCooldownHours],
  );
  if (!slot.rowCount) return { notificationIds: [], throttled: true };
  // Customers who switched promotions off receive nothing, including the in-app entry.
  const offer = input.discount.discountType === 'PERCENTAGE'
    ? `${input.discount.value}% off ${input.itemName}`
    : `RM ${(input.discount.value / 100).toFixed(2)} off ${input.itemName}`;
  const startsSoon = new Date(input.discount.startsAt) > new Date();
  const title = `New offer at ${restaurant.name}`;
  const message = startsSoon
    ? `${restaurant.name} has a new offer: ${offer}. It starts soon.`
    : `${restaurant.name} has a new offer: ${offer}.`;
  const metadata = JSON.stringify({
    restaurantId: input.restaurantId,
    menuItemId: input.menuItemId,
    discountType: input.discount.discountType,
    discountValue: input.discount.value,
    startsAt: input.discount.startsAt,
    endsAt: input.discount.endsAt || null,
  });
  const inserted = await client.query<{ id: string }>(
    `WITH recipients AS (
       SELECT u.id
       FROM users u
       LEFT JOIN notification_preferences p ON p.user_id = u.id
       WHERE u.role = 'CUSTOMER' AND COALESCE(p.promotions_enabled, true)
     ),
     ensured AS (
       INSERT INTO notification_preferences(user_id)
       SELECT id FROM recipients
       ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
       RETURNING user_id
     ),
     inserted AS (
       INSERT INTO notifications(user_id, type, category, title, message, metadata)
       SELECT user_id, 'PROMOTION', 'PROMOTION', $1, $2, $3::jsonb
       FROM ensured
       RETURNING id, user_id
     ),
     delivered AS (
       INSERT INTO notification_deliveries(notification_id, channel, status, delivered_at)
       SELECT n.id, channel.name,
         CASE
           WHEN channel.name = 'EMAIL' AND p.email_enabled THEN 'QUEUED'
           WHEN channel.name = 'SMS' AND p.sms_enabled AND u.phone IS NOT NULL AND u.phone_verified_at IS NOT NULL THEN 'QUEUED'
           WHEN channel.name = 'PUSH' AND p.push_enabled THEN 'QUEUED'
           WHEN channel.name = 'REALTIME' AND p.realtime_enabled THEN 'DELIVERED'
           ELSE 'SKIPPED'
         END,
         CASE WHEN channel.name = 'REALTIME' AND p.realtime_enabled THEN now() ELSE NULL END
       FROM inserted n
       JOIN users u ON u.id = n.user_id
       JOIN notification_preferences p ON p.user_id = n.user_id
       CROSS JOIN (VALUES ('EMAIL'), ('SMS'), ('PUSH'), ('REALTIME')) AS channel(name)
       RETURNING notification_id
     )
     SELECT DISTINCT notification_id AS id FROM delivered`,
    [title, message, metadata],
  );
  return { notificationIds: inserted.rows.map((row) => row.id), throttled: false };
}

export async function writeMenuItemConfiguration(client: PoolClient, menuItemId: string, body: MenuItemInput) {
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

// Image columns hold stored-file references (or legacy/external URLs). Responses carry URLs
// the browser can load: stable public links, or short-lived signed links for private files.
export function withRestaurantImageUrls<T extends object>(row: T): T {
  const record = row as Record<string, unknown>;
  return { ...row, logoUrl: presentFileUrl(record.logoUrl as string | null), bannerUrl: presentFileUrl(record.bannerUrl as string | null) };
}

export function withMenuItemImageUrl<T extends object>(row: T): T {
  return { ...row, imageUrl: presentFileUrl((row as Record<string, unknown>).imageUrl as string | null) };
}

export function effectiveBasePrice(basePriceCents: number, discount: { discount_type: string | null; value: number | null; starts_at: Date | null; ends_at: Date | null; is_active: boolean | null }) {
  if (!discount.is_active || !discount.discount_type || !discount.value || !discount.starts_at || discount.starts_at > new Date() || (discount.ends_at && discount.ends_at <= new Date())) return basePriceCents;
  return discount.discount_type === 'PERCENTAGE'
    ? Math.max(0, Math.round(basePriceCents * (1 - discount.value / 100)))
    : Math.max(0, basePriceCents - discount.value);
}

export type AuthTokenType = 'VERIFY_EMAIL' | 'RESET_PASSWORD' | 'REFRESH';
export type OneTimeTokenType = Exclude<AuthTokenType, 'REFRESH'>;

export async function createToken(userId: string, type: AuthTokenType, rawToken: string, hours: number) {
  await pool.query(
    "INSERT INTO auth_tokens(user_id, token_hash, type, expires_at) VALUES($1, $2, $3, now() + ($4 * interval '1 hour'))",
    [userId, hashToken(rawToken), type, hours],
  );
}

/** Only the most recently issued verification/reset link should work. */
export async function createOneTimeToken(userId: string, type: OneTimeTokenType, rawToken: string, hours: number) {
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

export function verificationPath(token: string) {
  return `/verify-email?token=${encodeURIComponent(token)}`;
}

export function resetPasswordPath(token: string) {
  return `/reset-password?token=${encodeURIComponent(token)}`;
}

export async function sendVerificationEmail(user: { id: string; email: string }) {
  const token = randomToken();
  await createOneTimeToken(user.id, 'VERIFY_EMAIL', token, 24);
  await sendLink(user.email, 'Verify your Mahbub email', verificationPath(token));
}

// The refresh token lives only in an HttpOnly cookie, so page scripts (including injected
// ones) can never read it. It is scoped to the auth routes, which are the only endpoints
// that use it. SameSite=Strict keeps other sites from sending it; the CORS origin check in
// app.ts rejects requests from untrusted origins as well.
export const refreshCookieName = 'mahbub_refresh';
export const refreshCookieMaxAgeMs = 30 * 24 * 60 * 60 * 1000;

export function refreshCookieOptions(): CookieOptions {
  const configured = (process.env.AUTH_COOKIE_SAME_SITE || 'strict').trim().toLowerCase();
  const sameSite = configured === 'lax' || configured === 'none' ? configured : 'strict';
  const secure = process.env.AUTH_COOKIE_SECURE?.trim()
    ? process.env.AUTH_COOKIE_SECURE.trim() === 'true'
    : process.env.NODE_ENV === 'production';
  // Browsers only accept SameSite=None together with Secure.
  return { httpOnly: true, sameSite, secure: secure || sameSite === 'none', path: '/api/auth' };
}

export function setRefreshCookie(res: Response, refreshToken: string) {
  res.cookie(refreshCookieName, refreshToken, { ...refreshCookieOptions(), maxAge: refreshCookieMaxAgeMs });
}

export function clearRefreshCookie(res: Response) {
  res.clearCookie(refreshCookieName, refreshCookieOptions());
}

export function readRefreshCookie(req: Request) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === refreshCookieName) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

// Each test message costs money and lands on a real phone, so allow one per user per minute.
export const whatsappTestCooldownMs = 60_000;
export const lastWhatsAppTestAt = new Map<string, number>();
export const riderRestaurantError = 'Rider accounts cannot manage restaurants. Sign in with a restaurant owner account.';
export const restaurantProfileColumns = `id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
  business_hours AS "businessHours", cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
  minimum_order_cents AS "minimumOrderCents", status, listing_status AS "listingStatus", created_at AS "createdAt", updated_at AS "updatedAt"`;
export const geocodeUserLimit = userRateLimit({ scope: 'geocode', windowMs: 60 * 60_000, max: Number(process.env.GEOCODE_RATE_LIMIT_MAX || 30) });
export const supportTicketUserLimit = userRateLimit({ scope: 'support-ticket', windowMs: 24 * 60 * 60_000, max: Number(process.env.SUPPORT_TICKET_RATE_LIMIT_MAX || 5) });
export const supportMessageUserLimit = userRateLimit({ scope: 'support-message', windowMs: 60 * 60_000, max: Number(process.env.SUPPORT_MESSAGE_RATE_LIMIT_MAX || 30) });
// Every cancellation request alerts a kitchen, so asking (and asking again after withdrawing) is capped per customer.
export const cancellationRequestUserLimit = userRateLimit({ scope: 'cancellation-request', windowMs: 60 * 60_000, max: 10 });

export { Router, z, analyticsRangeSchema, formatAdminAnalyticsCsv, formatOwnerAnalyticsCsv, getAdminAnalytics, getOwnerAnalytics, auth, hashPassword, hashToken, issueTokens, randomToken, verifyPasswordOrPlaceholder, verifyRefreshToken, isRestaurantWithinBusinessHours, customerCancellationError, customerCancellationFor, hasOpenCancellationRequest, couponLimitError, EmailNotVerifiedError, generateWhatsAppCode, hashWhatsAppCode, malaysiaDate, riderDocumentExpiryError, riderDocumentSetError, whatsAppCodeMatches, decodeCursor, pageAfter, pageLimitSchema, userRateLimit, distanceKm, isWithinDeliveryRadius, validCoordinates, pool, tx, geocodeAddress, GeocodeLookupError, reverseGeocode, sendLink, sendNotificationEmail, deleteStoredFiles, isImageDataUrl, isOwnFileUrl, presentFileUrl, resolveImageInput, StagedUploads, assertStripeCheckoutMatchesOrder, constructStripeWebhookEvent, createOrderCheckoutSession, expireCheckoutSession, getStripe, isStripeConfigured, refundCheckoutPayment, stripeCurrency, StripeCheckoutMismatchError, StripeConfigError, StripeSessionNotLinkedError, stripePublishableKey, isWhatsAppConfigured, sendNotificationWhatsApp, toStoredPhone, WhatsAppConfigError, WhatsAppDeliveryError };
export type { CookieOptions, Request, Response, PoolClient, Coordinates };
