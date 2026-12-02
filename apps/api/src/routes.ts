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
  constructStripeWebhookEvent,
  createOrderCheckoutSession,
  expireCheckoutSession,
  getStripe,
  isStripeConfigured,
  refundCheckoutPayment,
  StripeConfigError,
  stripePublishableKey,
} from './stripe';
import { isWhatsAppConfigured, sendNotificationWhatsApp, toStoredPhone, WhatsAppConfigError, WhatsAppDeliveryError } from './whatsapp';

export const router = Router();

const emailSchema = z.string().trim().email().transform((value) => value.toLowerCase());
const passwordSchema = z.string().min(8).max(72);
const accountRoleSchema = z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']);
const reviewTargetSchema = z.enum(['RESTAURANT', 'RIDER']);
const customerReviewSchema = z.object({
  orderId: z.string().uuid(),
  // Defaulting maintains support for customers using the original restaurant-only form.
  target: reviewTargetSchema.default('RESTAURANT'),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});
type ReviewTarget = z.infer<typeof reviewTargetSchema>;
const genericEmailMessage = 'If an account exists, an email has been sent.';
const restaurantStatusSchema = z.enum(['OPEN', 'BUSY', 'CLOSED']);
const restaurantIdQuerySchema = z.object({ restaurantId: z.string().uuid().optional() });
const restaurantDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const pendingOrderExpiryHours = Math.max(1, Number(process.env.PENDING_ORDER_EXPIRY_HOURS) || 2);
// Stripe closes a Checkout Session at its own expires_at. Waiting a little longer before
// cancelling locally means a payment completed in the final seconds is never cancelled.
const stripeCheckoutGraceMinutes = 5;
const configuredPromotionCooldownHours = Number(process.env.PROMOTION_NOTIFY_COOLDOWN_HOURS);
// Each menu item can broadcast its offer to customers at most once per cooldown window.
const promotionNotifyCooldownHours = process.env.PROMOTION_NOTIFY_COOLDOWN_HOURS?.trim() && Number.isFinite(configuredPromotionCooldownHours)
  ? Math.max(0, configuredPromotionCooldownHours)
  : 24;
// A new upload (data URL, checked by file signature), the URL the API returned for the
// current image, or an external https URL. resolveImageInput applies the full rules.
const restaurantImageSchema = z
  .string()
  .max(1_500_000)
  .refine((value) => isImageDataUrl(value) || isOwnFileUrl(value) || /^https:\/\/\S+$/.test(value), 'Upload a PNG, JPEG, or WebP image');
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
const paymentMethodSchema = z.enum(['CASH', 'STRIPE']);
const riderVerificationStatusSchema = z.enum(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']);
const riderAvailabilitySchema = z.enum(['OFFLINE', 'ONLINE', 'ON_DELIVERY']);
const riderVehicleSchema = z
  .object({
    vehicleType: z.enum(['SCOOTER', 'MOTORCYCLE']),
    plateNumber: z.string().trim().min(2).max(20).optional().nullable(),
    make: z.string({ required_error: 'Vehicle make is required' }).trim().min(1, 'Vehicle make is required').max(60),
    model: z.string({ required_error: 'Vehicle model is required' }).trim().min(1, 'Vehicle model is required').max(60),
    colour: z.string({ required_error: 'Vehicle colour is required' }).trim().min(1, 'Vehicle colour is required').max(40),
    capacityKg: z.number({ required_error: 'Vehicle carrying capacity is required' }).positive('Vehicle carrying capacity must be greater than zero').max(5_000),
    isActive: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (!value.plateNumber) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['plateNumber'], message: 'A vehicle registration number is required' });
    }
  });
const riderProfileUpdateSchema = z.object({
  emergencyContactName: z.string({ required_error: 'Emergency contact name is required' }).trim().min(2, 'Emergency contact name is required').max(100),
  emergencyContactPhone: z.string({ required_error: 'Emergency contact phone is required' }).trim().min(5, 'Emergency contact phone is required').max(30),
});
const coordinateSchema = z.number().finite();
const riderLocationSchema = z.object({
  latitude: coordinateSchema.min(-90).max(90),
  longitude: coordinateSchema.min(-180).max(180),
  accuracyMeters: z.number().finite().min(0).max(100_000).nullable().optional(),
  headingDegrees: z.number().finite().min(0).max(360).nullable().optional(),
  speedMps: z.number().finite().min(0).max(1_000).nullable().optional(),
});
const riderDocumentImageSchema = z
  .string()
  .max(1_500_000)
  .refine(isImageDataUrl, 'Upload a PNG, JPEG, or WebP image');
// Rejects impossible calendar dates such as 2026-02-30, which PostgreSQL would refuse.
const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, 'Enter a valid date');
const riderVerificationSubmissionSchema = z.object({
  documents: z.array(z.object({
    documentType: z.enum(['NATIONAL_ID', 'DRIVING_LICENSE', 'VEHICLE_REGISTRATION', 'INSURANCE']),
    documentUrl: riderDocumentImageSchema,
    expiresAt: calendarDateSchema.nullable().optional(),
  })).min(1).max(1),
});
const riderVerificationReviewSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
  note: z.string().trim().min(2).max(500).optional(),
});
const riderVerificationCancellationSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
const riderPayoutStatusSchema = z.enum(['PENDING', 'APPROVED', 'PAID', 'VOID']);
const riderPayoutPolicySchema = z.object({
  baseCents: z.number().int().min(0).max(1_000_000),
  percentage: z.number().finite().min(0).max(100),
});
const riderPayoutUpdateSchema = z.object({
  status: z.enum(['APPROVED', 'PAID', 'VOID']),
  reference: z.string().trim().min(1).max(180).optional(),
  note: z.string().trim().min(1).max(500).optional(),
});
const riderPayoutQueueQuerySchema = z.object({
  status: riderPayoutStatusSchema.optional(),
  riderUserId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(250).default(100),
});
const supportTicketStatusSchema = z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
const supportTicketPrioritySchema = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
const createSupportTicketSchema = z.object({
  orderId: z.string().uuid().optional(),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(1).max(4_000),
});
const supportTicketMessageSchema = z.object({ message: z.string().trim().min(1).max(4_000) });
const supportTicketUpdateSchema = z.object({
  status: supportTicketStatusSchema.optional(),
  priority: supportTicketPrioritySchema.optional(),
  assignedAuthorityUserId: z.string().uuid().nullable().optional(),
});
const supportTicketQueueQuerySchema = z.object({
  status: supportTicketStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const deliveryCompletionSchema = z.object({
  proofImageUrl: riderDocumentImageSchema,
  recipientName: z.string().trim().min(2).max(100).optional(),
  note: z.string().trim().max(500).optional(),
  location: riderLocationSchema.optional(),
});
const checkoutSchema = z.object({
  items: z.array(z.object({
    menuItemId: z.string().uuid(),
    quantity: z.number().int().min(1).max(50),
    variationOptionIds: z.array(z.string().uuid()).max(30).default([]),
    addOnIds: z.array(z.string().uuid()).max(30).default([]),
  })).min(1).max(30),
  couponCode: z.string().trim().toUpperCase().max(40).optional(),
  addressId: z.string().uuid(),
  paymentMethod: paymentMethodSchema.default('CASH'),
});
const restaurantOrderActionSchema = z.object({
  action: z.enum(['ACCEPT', 'REJECT', 'PREPARE', 'READY']),
  note: z.string().trim().max(300).optional(),
});
type CheckoutLine = z.infer<typeof checkoutSchema>['items'][number];
class OrderValidationError extends Error {}

const loyaltyPointsPerReward = 60;
const loyaltyRewardValueCents = 200;
const configuredRiderEarningBaseCents = Number(process.env.RIDER_EARNING_BASE_CENTS);
const configuredRiderEarningPercent = Number(process.env.RIDER_EARNING_PERCENT);
const defaultRiderEarningBaseCents = Number.isFinite(configuredRiderEarningBaseCents)
  ? Math.max(0, Math.round(configuredRiderEarningBaseCents))
  : 300;
const defaultRiderEarningPercent = Number.isFinite(configuredRiderEarningPercent)
  ? Math.round(Math.min(100, Math.max(0, configuredRiderEarningPercent)) * 100) / 100
  : 10;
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

async function isAdmin(userId: string) {
  return Boolean((await pool.query("SELECT 1 FROM users WHERE id=$1 AND (is_authority_admin=true OR role='ADMIN')", [userId])).rowCount);
}

type RiderPayoutPolicyRecord = {
  baseCents: number;
  percentage: number | string;
  updatedAt: Date;
  updatedByUserId: string | null;
};

type RiderPayoutPolicy = {
  baseCents: number;
  percentage: number;
  updatedAt: Date;
  updatedByUserId: string | null;
};

function formatRiderPayoutPolicy(policy: RiderPayoutPolicyRecord): RiderPayoutPolicy {
  return {
    baseCents: Number(policy.baseCents),
    percentage: Number(policy.percentage),
    updatedAt: policy.updatedAt,
    updatedByUserId: policy.updatedByUserId,
  };
}

// The environment values are retained strictly as first-run defaults. Once an
// authority user saves a policy, the database becomes the source of truth.
async function riderPayoutPolicy(client?: PoolClient): Promise<RiderPayoutPolicy> {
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

type RiderVehicleRecord = {
  vehicleType: 'SCOOTER' | 'MOTORCYCLE';
  plateNumber: string | null;
  make: string | null;
  model: string | null;
  colour: string | null;
  capacityKg: number | string | null;
};

type RiderVehicleMutationRecord = RiderVehicleRecord & {
  id: string;
  isActive: boolean;
};

type RiderProfileRecord = {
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

async function ensureRiderProfile(userId: string) {
  await pool.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
}

async function resetRiderVerification(client: PoolClient, userId: string, note: string, status: 'DRAFT' | 'REJECTED' = 'DRAFT') {
  await client.query(
    `UPDATE rider_profiles SET verification_status=$2, availability_status='OFFLINE',
                               verification_submitted_at=NULL, verified_at=NULL, verified_by_user_id=NULL,
                               verification_note=$3, updated_at=now()
     WHERE user_id=$1`,
    [userId, status, note],
  );
}

async function riderProfile(userId: string) {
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

async function lockRiderVerificationProfile(client: PoolClient, userId: string) {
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

function hasActiveVehicleDetailsChanged(vehicle: RiderVehicleMutationRecord, body: z.infer<typeof riderVehicleSchema>) {
  return vehicle.vehicleType !== body.vehicleType
    || (vehicle.plateNumber || null) !== (body.plateNumber || null)
    || vehicle.make !== body.make
    || vehicle.model !== body.model
    || vehicle.colour !== body.colour
    || !Number.isFinite(Number(vehicle.capacityKg))
    || Number(vehicle.capacityKg) !== body.capacityKg;
}

function riderVerificationPrerequisiteError(profile: Pick<RiderProfileRecord, 'activeVehicle' | 'emergencyContactName' | 'emergencyContactPhone'>) {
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

function riderEligibilityError(profile: RiderProfileRecord) {
  const prerequisiteError = riderVerificationPrerequisiteError(profile);
  if (prerequisiteError) return prerequisiteError;
  if (profile.verificationStatus !== 'APPROVED') {
    return profile.verificationStatus === 'PENDING'
      ? 'Your verification is under review. You cannot go online yet.'
      : 'Complete rider verification and obtain approval before going online.';
  }
  return undefined;
}

const riderSuspendedError = 'Your rider account is suspended. Contact Mahbub operations to restore access.';

function mapsDirectionsUrl(origin: string, destination: string, waypoint?: string) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('origin', origin);
  url.searchParams.set('destination', destination);
  url.searchParams.set('travelmode', 'driving');
  if (waypoint) url.searchParams.set('waypoints', waypoint);
  return url.toString();
}

const riderOrderSelect = `o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents",
  o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
  r.name AS "restaurantName", r.address AS "restaurantAddress", customer.full_name AS "customerName", customer.phone AS "customerPhone",
  COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
            FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items`;

// Every online rider can see the dispatch queue, so it only shows the delivery area.
// The customer's name, phone and street address are released after pickup (riderOrderSelect).
const availableRiderOrderSelect = `o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents",
  CASE WHEN o.delivery_address IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object(
    'city', o.delivery_address->>'city', 'state', o.delivery_address->>'state',
    'postalCode', o.delivery_address->>'postalCode', 'country', o.delivery_address->>'country')) END AS "deliveryAddress",
  o.created_at AS "createdAt", o.updated_at AS "updatedAt",
  r.name AS "restaurantName", r.address AS "restaurantAddress", NULL::text AS "customerName", NULL::text AS "customerPhone",
  COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity) ORDER BY oi.created_at)
            FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items`;

async function availableRiderOrders() {
  return (
    await pool.query(
      `SELECT ${availableRiderOrderSelect}
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.status='READY' AND o.rider_user_id IS NULL
         AND (o.payment_method <> 'STRIPE' OR o.payment_status = 'PAID')
       ORDER BY o.updated_at ASC
       LIMIT 100`,
    )
  ).rows;
}

async function activeRiderOrders(userId: string) {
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

async function addOrderStatusEvent(client: PoolClient, orderId: string, status: string, actorUserId?: string, note?: string) {
  await client.query(
    'INSERT INTO order_status_events(order_id, status, actor_user_id, note) VALUES($1,$2,$3,$4)',
    [orderId, status, actorUserId || null, note || null],
  );
}

// Some failures (for example an SMTP AggregateError when both IPv4 and IPv6 connections are
// refused) have an empty message, so fall back to the inner errors or the error code.
function describeError(error: unknown, fallback: string) {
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
    const expired = await client.query<{ id: string; payment_status: string }>(
      `UPDATE orders
       SET status='CANCELLED',
           payment_status=CASE WHEN payment_method='STRIPE' AND payment_status='PAID' THEN 'REFUND_PENDING' ELSE payment_status END,
           updated_at=now()
       WHERE status='PENDING'
         AND (payment_method <> 'STRIPE' OR payment_status = 'PAID')
         AND created_at <= now() - ($1::numeric * interval '1 hour')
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
      [notificationId, describeError(error, 'Email delivery failed')],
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
      [notificationId, describeError(error, 'WhatsApp delivery failed')],
    );
  }
}

async function dispatchNotification(notificationId: string) {
  await Promise.allSettled([
    dispatchNotificationEmail(notificationId),
    dispatchNotificationSms(notificationId),
  ]);
}

// Broadcasts (promotions, expiry sweeps) can produce many notifications at once. A few
// workers send them in turn so a large audience cannot exhaust the database pool or
// open hundreds of SMTP and WhatsApp connections at the same moment.
function dispatchNotificationsInBackground(notificationIds: string[], concurrency = 4) {
  if (!notificationIds.length) return;
  const queue = [...notificationIds];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) await dispatchNotification(id);
  };
  void Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
}

async function restoreLoyaltyRewardForOrder(client: PoolClient, orderId: string) {
  await client.query(
    'UPDATE loyalty_reward_coupons SET redeemed_order_id=NULL, redeemed_at=NULL WHERE redeemed_order_id=$1',
    [orderId],
  );
}

/**
 * Sends the refund for an order already marked REFUND_PENDING. The order is marked
 * REFUNDED only after Stripe accepts the refund; failures stay pending and are retried
 * by retryPendingStripeRefunds. Never throws, so it is safe to call without awaiting.
 */
async function refundStripeOrder(orderId: string) {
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

type StripePaymentOutcome = { notificationId?: string; refundOrderId?: string };

function completeStripePaymentOutcome(outcome: StripePaymentOutcome | undefined) {
  if (outcome?.notificationId) void dispatchNotification(outcome.notificationId);
  if (outcome?.refundOrderId) void refundStripeOrder(outcome.refundOrderId);
}

async function fulfillPaidStripeOrder(orderId: string, paymentIntentId?: string | null, amountTotal?: number | null): Promise<StripePaymentOutcome> {
  return tx(async (client) => {
    const order = (
      await client.query<{ id: string; total_cents: number; payment_status: string; status: string }>(
        `SELECT id, total_cents, payment_status, status FROM orders
         WHERE id=$1 AND payment_method='STRIPE' FOR UPDATE`,
        [orderId],
      )
    ).rows[0];
    if (!order) return {};
    // Already handled (PAID or refunding). Stripe retries and the success-page sync both land here.
    if (order.payment_status !== 'UNPAID') return {};
    if (typeof amountTotal === 'number' && amountTotal !== order.total_cents) {
      throw new OrderValidationError('Stripe payment amount does not match this order.');
    }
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

async function cancelUnpaidStripeOrder(orderId: string, note: string) {
  return tx(async (client) => {
    const current = (
      await client.query<{ id: string }>(
        `SELECT id FROM orders
         WHERE id=$1 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'
         FOR UPDATE`,
        [orderId],
      )
    ).rows[0];
    if (!current) return undefined;
    await client.query(`UPDATE orders SET status='CANCELLED', updated_at=now() WHERE id=$1`, [current.id]);
    await restoreLoyaltyRewardForOrder(client, current.id);
    await addOrderStatusEvent(client, current.id, 'CANCELLED', undefined, note);
    return queueOrderNotification(client, current.id, 'ORDER_CANCELLED', undefined, note);
  });
}

function stripePaymentIntentId(value: unknown) {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') return value.id;
  return null;
}

export async function applyPaidCheckoutSession(session: {
  metadata?: Record<string, string> | null;
  client_reference_id?: string | null;
  payment_status?: string | null;
  amount_total?: number | null;
  payment_intent?: unknown;
}): Promise<StripePaymentOutcome | undefined> {
  const orderId = session.metadata?.orderId || session.client_reference_id;
  if (!orderId || (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required')) return undefined;
  return fulfillPaidStripeOrder(orderId, stripePaymentIntentId(session.payment_intent), session.amount_total ?? null);
}

export async function handleStripeWebhook(req: Request, res: Response) {
  const signatureHeader = req.headers['stripe-signature'];
  const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!signature) return res.status(400).json({ error: 'Missing Stripe signature' });
  try {
    const event = constructStripeWebhookEvent(req.body, signature);
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object as { metadata?: Record<string, string> | null; client_reference_id?: string | null; payment_status?: string | null; amount_total?: number | null; payment_intent?: unknown };
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
    }
    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      const session = event.data.object as { metadata?: Record<string, string> | null; client_reference_id?: string | null };
      const orderId = session.metadata?.orderId || session.client_reference_id;
      if (orderId) {
        const notificationId = await cancelUnpaidStripeOrder(orderId, 'Stripe checkout was cancelled or expired.');
        if (notificationId) void dispatchNotification(notificationId);
      }
    }
    return res.json({ received: true });
  } catch (error) {
    if (error instanceof StripeConfigError || (error instanceof Error && /signature/i.test(error.message))) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Stripe webhook failed', error);
    return res.status(500).json({ error: 'Stripe webhook failed' });
  }
}

async function queueOrderNotification(client: PoolClient, orderId: string, type: NotificationType, actorUserId?: string, cancellationReason?: string) {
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
  const copy: Record<NotificationType, { title: string; message: string }> = {
    ORDER_PLACED: { title: 'Order placed', message: `Your order from ${order.restaurant_name} is in the queue. We’ll keep you posted.` },
    ORDER_ACCEPTED: { title: 'Order accepted', message: `${order.restaurant_name} accepted your order and the kitchen is getting started.` },
    RIDER_ASSIGNED: { title: 'Rider assigned', message: `${order.actor_name || 'A rider'} is on the way with your order from ${order.restaurant_name}.` },
    DELIVERED: { title: 'Order delivered', message: `Your order from ${order.restaurant_name} was delivered. Enjoy your meal!${deliveredReviewPrompt}` },
    ORDER_CANCELLED: {
      title: 'Order cancelled',
      message: cancellationReason
        ? `Your order from ${order.restaurant_name} was cancelled. ${cancellationReason}${refundNotice}`
        : `Your order from ${order.restaurant_name} was cancelled.${refundNotice} Please try another restaurant.`,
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
  const recipients = await client.query<{ id: string }>(
    `SELECT u.id FROM users u
     LEFT JOIN notification_preferences p ON p.user_id=u.id
     WHERE u.role='CUSTOMER' AND COALESCE(p.promotions_enabled, true)
     ORDER BY u.created_at`,
  );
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
  return { notificationIds, throttled: false };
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

// Image columns hold stored-file references (or legacy/external URLs). Responses carry URLs
// the browser can load: stable public links, or short-lived signed links for private files.
function withRestaurantImageUrls<T extends object>(row: T): T {
  const record = row as Record<string, unknown>;
  return { ...row, logoUrl: presentFileUrl(record.logoUrl as string | null), bannerUrl: presentFileUrl(record.bannerUrl as string | null) };
}

function withMenuItemImageUrl<T extends object>(row: T): T {
  return { ...row, imageUrl: presentFileUrl((row as Record<string, unknown>).imageUrl as string | null) };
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

// The refresh token lives only in an HttpOnly cookie, so page scripts (including injected
// ones) can never read it. It is scoped to the auth routes, which are the only endpoints
// that use it. SameSite=Strict keeps other sites from sending it; the CORS origin check in
// server.ts rejects requests from untrusted origins as well.
const refreshCookieName = 'mahbub_refresh';
const refreshCookieMaxAgeMs = 30 * 24 * 60 * 60 * 1000;

function refreshCookieOptions(): CookieOptions {
  const configured = (process.env.AUTH_COOKIE_SAME_SITE || 'strict').trim().toLowerCase();
  const sameSite = configured === 'lax' || configured === 'none' ? configured : 'strict';
  const secure = process.env.AUTH_COOKIE_SECURE?.trim()
    ? process.env.AUTH_COOKIE_SECURE.trim() === 'true'
    : process.env.NODE_ENV === 'production';
  // Browsers only accept SameSite=None together with Secure.
  return { httpOnly: true, sameSite, secure: secure || sameSite === 'none', path: '/api/auth' };
}

function setRefreshCookie(res: Response, refreshToken: string) {
  res.cookie(refreshCookieName, refreshToken, { ...refreshCookieOptions(), maxAge: refreshCookieMaxAgeMs });
}

function clearRefreshCookie(res: Response) {
  res.clearCookie(refreshCookieName, refreshCookieOptions());
}

function readRefreshCookie(req: Request) {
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

// Each test message costs money and lands on a real phone, so allow one per user per minute.
const whatsappTestCooldownMs = 60_000;
const lastWhatsAppTestAt = new Map<string, number>();

router.post('/notification-preferences/test-whatsapp', auth, async (req, res, next) => {
  try {
    const now = Date.now();
    const previous = lastWhatsAppTestAt.get(req.userId!);
    if (previous && now - previous < whatsappTestCooldownMs) {
      const seconds = Math.ceil((whatsappTestCooldownMs - (now - previous)) / 1000);
      return res.status(429).json({ error: `Please wait ${seconds} seconds before sending another test message.` });
    }
    const user = (await pool.query('SELECT phone FROM users WHERE id=$1', [req.userId])).rows[0];
    if (!user?.phone) return res.status(400).json({ error: 'Save a WhatsApp number first.' });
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
    if (error instanceof WhatsAppConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof WhatsAppDeliveryError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

// These callbacks are unauthenticated, so they only log a bounded, JSON-encoded summary
// (a raw template string would let a caller inject fake log lines).
const webhookLogValue = (value: unknown, fallback: string) => (typeof value === 'string' && value ? value.slice(0, 200) : fallback);

router.post('/webhooks/vonage/inbound', (req, res) => {
  console.info(JSON.stringify({
    level: 'info',
    event: 'vonage_whatsapp_inbound',
    from: webhookLogValue(req.body?.from, 'unknown'),
    text: webhookLogValue(req.body?.text, webhookLogValue(req.body?.message_type, 'inbound')),
  }));
  return res.status(200).json({ ok: true });
});

router.post('/webhooks/vonage/status', (req, res) => {
  console.info(JSON.stringify({
    level: 'info',
    event: 'vonage_whatsapp_status',
    messageId: webhookLogValue(req.body?.message_uuid ?? req.body?.messageId, 'unknown'),
    status: webhookLogValue(req.body?.status, 'unknown'),
  }));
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
    return res.json({
      restaurants: restaurants.rows.map(withRestaurantImageUrls),
      availableRestaurants: availableRestaurants.rows.map(withRestaurantImageUrls),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/owner/restaurant', auth, async (req, res, next) => {
  try {
    // Resolve the restaurant exactly like the other owner routes (the requested one, or the
    // owner's first), so multi-restaurant owners never get an arbitrary row back.
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.json({ restaurant: null });
    const restaurant = (
      await pool.query(
        `SELECT id, name, description, phone, address, city,
                logo_url AS "logoUrl", banner_url AS "bannerUrl", business_hours AS "businessHours",
                cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
                minimum_order_cents AS "minimumOrderCents", status, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM restaurants WHERE id=$1 AND owner_user_id=$2`,
        [restaurantId, req.userId],
      )
    ).rows[0];
    return res.json({ restaurant: restaurant ? withRestaurantImageUrls(restaurant) : null });
  } catch (error) {
    next(error);
  }
});

const riderRestaurantError = 'Rider accounts cannot manage restaurants. Sign in with a restaurant owner account.';
const restaurantProfileColumns = `id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
  business_hours AS "businessHours", cuisine_categories AS "cuisineCategories", delivery_radius_km::float AS "deliveryRadiusKm",
  minimum_order_cents AS "minimumOrderCents", status, created_at AS "createdAt", updated_at AS "updatedAt"`;

router.post('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const body = restaurantProfileSchema.parse(req.body);
    // Taking on a restaurant switches the account to the owner role, which would strand a
    // rider's active delivery and remove their rider workspace.
    if (await isRider(req.userId!)) return res.status(403).json({ error: riderRestaurantError });
    const uploads = await StagedUploads.stage({ logo: body.logoUrl, banner: body.bannerUrl }, 'public');
    let restaurant;
    try {
      const logo = resolveImageInput(body.logoUrl, null, uploads, 'logo');
      const banner = resolveImageInput(body.bannerUrl, null, uploads, 'banner');
      restaurant = await tx(async (client) => {
        await client.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
        return (
          await client.query(
            `INSERT INTO restaurants(owner_user_id, name, description, phone, address, city, logo_url, banner_url, business_hours, cuisine_categories, cuisine, delivery_radius_km, minimum_order_cents, status, owner_assigned_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())
             RETURNING ${restaurantProfileColumns}`,
            [req.userId, body.name, body.description || null, body.phone, body.address, body.city, logo, banner, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status],
          )
        ).rows[0];
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    await uploads.settle();
    return res.status(201).json({ restaurant: withRestaurantImageUrls(restaurant) });
  } catch (error) {
    next(error);
  }
});

router.put('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const { restaurantId: requestedRestaurantId } = restaurantIdQuerySchema.parse(req.query);
    const body = restaurantProfileSchema.parse(req.body);
    // Without this, a request with no ?restaurantId would overwrite every restaurant the owner manages.
    const restaurantId = await ownedRestaurantId(req.userId!, requestedRestaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const uploads = await StagedUploads.stage({ logo: body.logoUrl, banner: body.bannerUrl }, 'public');
    let result;
    try {
      result = await tx(async (client) => {
        // Lock the row so the "is this image unchanged?" decision matches the value being replaced.
        const current = (
          await client.query<{ logo_url: string | null; banner_url: string | null }>(
            'SELECT logo_url, banner_url FROM restaurants WHERE id=$1 AND owner_user_id=$2 FOR UPDATE',
            [restaurantId, req.userId],
          )
        ).rows[0];
        if (!current) return undefined;
        const logo = resolveImageInput(body.logoUrl, current.logo_url, uploads, 'logo');
        const banner = resolveImageInput(body.bannerUrl, current.banner_url, uploads, 'banner');
        const restaurant = (
          await client.query(
            `UPDATE restaurants
             SET name=$2, description=$3, phone=$4, address=$5, city=$6, logo_url=$7, banner_url=$8,
                 business_hours=$9, cuisine_categories=$10, cuisine=$11, delivery_radius_km=$12,
                 minimum_order_cents=$13, status=$14, updated_at=now()
             WHERE owner_user_id=$1 AND id=$15
             RETURNING ${restaurantProfileColumns}`,
            [req.userId, body.name, body.description || null, body.phone, body.address, body.city, logo, banner, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status, restaurantId],
          )
        ).rows[0];
        const replaced = [current.logo_url !== logo ? current.logo_url : null, current.banner_url !== banner ? current.banner_url : null];
        return { restaurant, replaced };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    if (!result) {
      await uploads.discard();
      return res.status(404).json({ error: 'Restaurant profile not found' });
    }
    await uploads.settle();
    // Old images are removed only after the new values are committed.
    await deleteStoredFiles(result.replaced);
    return res.json({ restaurant: withRestaurantImageUrls(result.restaurant) });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/restaurant/:id/claim', auth, async (req, res, next) => {
  try {
    const restaurantId = z.string().uuid().parse(req.params.id);
    if (await isRider(req.userId!)) return res.status(403).json({ error: riderRestaurantError });
    const restaurant = await tx(async (client) => {
      // owner_assigned_at scopes the new owner's order list to orders placed from now on,
      // so claiming a listing never reveals earlier customers' names, phones or addresses.
      const claimed = (
        await client.query(
          `UPDATE restaurants
           SET owner_user_id=$2, owner_assigned_at=now(), updated_at=now()
           WHERE id=$1 AND owner_user_id IS NULL
           RETURNING id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
                     business_hours AS "businessHours", cuisine_categories AS "cuisineCategories",
                     delivery_radius_km::float AS "deliveryRadiusKm", minimum_order_cents AS "minimumOrderCents",
                     status, created_at AS "createdAt", updated_at AS "updatedAt"`,
          [restaurantId, req.userId],
        )
      ).rows[0];
      if (claimed) await client.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
      return claimed;
    });
    if (!restaurant) return res.status(409).json({ error: 'This restaurant is already managed or no longer available.' });
    return res.json({ restaurant: withRestaurantImageUrls(restaurant) });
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
      ...withMenuItemImageUrl(item),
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
    const uploads = await StagedUploads.stage({ image: body.imageUrl }, 'public');
    let item;
    try {
      const image = resolveImageInput(body.imageUrl, null, uploads, 'image');
      item = await tx(async (client) => {
        const category = await client.query('SELECT id FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [body.categoryId, restaurantId]);
        if (!category.rowCount) return undefined;
        const created = (
          await client.query<{ id: string }>(
            `INSERT INTO menu_items(restaurant_id, category_id, name, description, image_url, base_price_cents, preparation_time_minutes, is_available, display_order)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [restaurantId, body.categoryId, body.name, body.description || null, image, body.basePriceCents, body.preparationTimeMinutes, body.isAvailable, body.displayOrder],
          )
        ).rows[0];
        await writeMenuItemConfiguration(client, created.id, body);
        const promotion = shouldNotifyPromotion(undefined, body.discount)
          ? await queueRestaurantPromotionNotifications(client, { restaurantId, menuItemId: created.id, itemName: body.name, discount: body.discount! })
          : { notificationIds: [], throttled: false };
        return { item: created, promotionNotificationIds: promotion.notificationIds };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    if (!item) {
      await uploads.discard();
      return res.status(400).json({ error: 'Choose a category from your restaurant menu' });
    }
    await uploads.settle();
    dispatchNotificationsInBackground(item.promotionNotificationIds);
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
    const uploads = await StagedUploads.stage({ image: body.imageUrl }, 'public');
    let item;
    try {
      item = await tx(async (client) => {
        const category = await client.query('SELECT id FROM menu_categories WHERE id=$1 AND restaurant_id=$2', [body.categoryId, restaurantId]);
        if (!category.rowCount) return undefined;
        const current = (
          await client.query<{ image_url: string | null }>(
            'SELECT image_url FROM menu_items WHERE id=$1 AND restaurant_id=$2 FOR UPDATE',
            [req.params.id, restaurantId],
          )
        ).rows[0];
        if (!current) return undefined;
        const image = resolveImageInput(body.imageUrl, current.image_url, uploads, 'image');
        const updated = (
          await client.query<{ id: string }>(
            `UPDATE menu_items SET category_id=$3, name=$4, description=$5, image_url=$6, base_price_cents=$7,
               preparation_time_minutes=$8, is_available=$9, display_order=$10, updated_at=now()
             WHERE id=$1 AND restaurant_id=$2 RETURNING id`,
            [req.params.id, restaurantId, body.categoryId, body.name, body.description || null, image, body.basePriceCents, body.preparationTimeMinutes, body.isAvailable, body.displayOrder],
          )
        ).rows[0];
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
        // An edit inside the cooldown window saves normally but does not re-broadcast the offer.
        const promotion = shouldNotifyPromotion(previousDiscount, body.discount)
          ? await queueRestaurantPromotionNotifications(client, { restaurantId, menuItemId: updated.id, itemName: body.name, discount: body.discount! })
          : { notificationIds: [], throttled: false };
        return { item: updated, promotionNotificationIds: promotion.notificationIds, replacedImage: current.image_url !== image ? current.image_url : null };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    if (!item) {
      await uploads.discard();
      return res.status(404).json({ error: 'Menu item or category not found' });
    }
    await uploads.settle();
    await deleteStoredFiles([item.replacedImage]);
    dispatchNotificationsInBackground(item.promotionNotificationIds);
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
      if (!item.is_active || (item.ends_at && item.ends_at <= new Date())) return { notificationIds: [], unavailable: true, throttled: false };
      const discount = {
        discountType: item.discount_type,
        value: Number(item.value),
        startsAt: item.starts_at.toISOString(),
        endsAt: item.ends_at?.toISOString() || null,
        isActive: item.is_active,
      } satisfies NonNullable<MenuItemInput['discount']>;
      const sent = await queueRestaurantPromotionNotifications(client, {
        restaurantId,
        menuItemId: item.id,
        itemName: item.name,
        discount,
      });
      return { notificationIds: sent.notificationIds, unavailable: false, throttled: sent.throttled };
    });
    if (!promotion) return res.status(404).json({ error: 'An active promotion was not found for this menu item' });
    if (promotion.unavailable) return res.status(409).json({ error: 'Only active, unexpired promotions can be sent to customers' });
    if (promotion.throttled) {
      return res.status(429).json({ error: `Customers were already notified about this offer. Each item can send one promotion every ${promotionNotifyCooldownHours} hours.` });
    }
    dispatchNotificationsInBackground(promotion.notificationIds);
    return res.json({ promotionRecipientCount: promotion.notificationIds.length });
  } catch (error) {
    next(error);
  }
});

router.delete('/owner/menu/items/:id', auth, async (req, res, next) => {
  try {
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const deleted = await pool.query<{ id: string; image_url: string | null }>(
      'DELETE FROM menu_items WHERE id=$1 AND restaurant_id=$2 RETURNING id, image_url',
      [req.params.id, restaurantId],
    );
    if (!deleted.rowCount) return res.status(404).json({ error: 'Menu item not found' });
    await deleteStoredFiles(deleted.rows.map((row) => row.image_url));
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
    const maxSavedAddresses = 20;
    const body = z
      .object({
        label: z.string().trim().min(1).max(60),
        recipientName: z.string().trim().min(2).max(100),
        phone: z.string().trim().min(5).max(30),
        line1: z.string().trim().min(3).max(300),
        line2: z.string().trim().max(300).optional(),
        city: z.string().trim().min(2).max(100),
        state: z.string().trim().max(100).optional(),
        postalCode: z.string().trim().min(3).max(20),
        country: z.string().trim().min(2).max(60).default('Malaysia'),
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
      // Lock the account row so concurrent requests cannot both pass the address cap.
      await client.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [req.userId]);
      const saved = await client.query('SELECT COUNT(*)::int AS count FROM addresses WHERE user_id=$1', [req.userId]);
      if (Number(saved.rows[0]?.count) >= maxSavedAddresses) return undefined;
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
    if (!address) return res.status(409).json({ error: `You can save up to ${maxSavedAddresses} addresses. Delete one before adding another.` });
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
    return res.json({ restaurants: restaurants.rows.map(withRestaurantImageUrls) });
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
    const [categoryResult, itemResult, variationResult, variationOptionResult, addOnGroupResult, addOnResult, reviewSummaryResult, reviewResult] = await Promise.all([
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
      // Restaurant pages may show customer feedback, but never rider reviews.
      pool.query(
        `SELECT ROUND(AVG(v.rating)::numeric, 1)::float AS "averageRating", COUNT(*)::int AS "reviewCount"
         FROM reviews v
         WHERE v.restaurant_id=$1 AND v.target_type='RESTAURANT'`,
        [restaurant.id],
      ),
      // Keep reviewer identities private on the public restaurant page. A review
      // ID is enough for a stable UI key; order and customer identifiers stay private.
      pool.query(
        `SELECT v.id, v.rating, v.comment, v.created_at AS "createdAt", 'Verified customer'::text AS "reviewerName"
         FROM reviews v
         WHERE v.restaurant_id=$1 AND v.target_type='RESTAURANT'
         ORDER BY v.created_at DESC
         LIMIT 50`,
        [restaurant.id],
      ),
    ]);
    const items = itemResult.rows.map((item) => ({
      ...withMenuItemImageUrl(item),
      variations: variationResult.rows.filter((variation) => variation.menuItemId === item.id).map((variation) => ({ ...variation, options: variationOptionResult.rows.filter((option) => option.variationId === variation.id) })),
      addOnGroups: addOnGroupResult.rows.filter((group) => group.menuItemId === item.id).map((group) => ({ ...group, options: addOnResult.rows.filter((option) => option.addOnGroupId === group.id) })),
    }));
    return res.json({
      restaurant: { ...withRestaurantImageUrls(restaurant), reviewSummary: reviewSummaryResult.rows[0] },
      categories: categoryResult.rows.map((category) => ({ ...category, items: items.filter((item) => item.categoryId === category.id) })),
      reviews: reviewResult.rows,
    });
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
    const saved = await pool.query(
      `INSERT INTO favorites(user_id, restaurant_id)
       SELECT $1, id FROM restaurants WHERE id=$2
       ON CONFLICT DO NOTHING
       RETURNING restaurant_id`,
      [req.userId, restaurantId.data],
    );
    if (!saved.rowCount) {
      const exists = await pool.query('SELECT 1 FROM restaurants WHERE id=$1', [restaurantId.data]);
      if (!exists.rowCount) return res.status(404).json({ error: 'Restaurant not found' });
    }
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
      `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              o.payment_status AS "paymentStatus", o.paid_at AS "paidAt",
              o.restaurant_id AS "restaurantId", r.name AS "restaurantName", o.rider_user_id AS "riderUserId", rider.full_name AS "riderName",
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "restaurantReviewed",
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER') AS "riderReviewed",
              -- Keep the original field for older clients; it represents the restaurant review.
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "reviewed",
              (o.status='DELIVERED' AND o.restaurant_id IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT'
              )) AS "canReviewRestaurant",
              (o.status='DELIVERED' AND o.rider_user_id IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER'
              )) AS "canReviewRider"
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
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
                o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
                o.payment_status AS "paymentStatus", o.paid_at AS "paidAt",
                o.restaurant_id AS "restaurantId", r.name AS "restaurantName", r.address AS "restaurantAddress",
                o.rider_user_id AS "riderUserId", rider.full_name AS "riderName",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "restaurantReviewed",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER') AS "riderReviewed",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "reviewed",
                (o.status='DELIVERED' AND o.restaurant_id IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT'
                )) AS "canReviewRestaurant",
                (o.status='DELIVERED' AND o.rider_user_id IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER'
                )) AS "canReviewRider"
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

router.post('/orders/stripe/sync', auth, async (req, res, next) => {
  try {
    const { sessionId } = z.object({ sessionId: z.string().min(8).max(200) }).parse(req.body);
    const stripe = getStripe();
    if (!stripe) throw new StripeConfigError();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const orderId = session.metadata?.orderId || session.client_reference_id;
    if (!orderId) return res.status(400).json({ error: 'This Stripe session is not linked to an order.' });
    const owned = await pool.query('SELECT id FROM orders WHERE id=$1 AND user_id=$2', [orderId, req.userId]);
    if (!owned.rowCount) return res.status(404).json({ error: 'Order not found' });
    if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
    } else if (session.status === 'expired') {
      const notificationId = await cancelUnpaidStripeOrder(orderId, 'Stripe checkout expired before payment was completed.');
      if (notificationId) void dispatchNotification(notificationId);
    }
    const order = (
      await pool.query(
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus", o.total_cents AS "totalCents",
                o.paid_at AS "paidAt", r.name AS "restaurantName"
         FROM orders o LEFT JOIN restaurants r ON r.id=o.restaurant_id
         WHERE o.id=$1 AND o.user_id=$2`,
        [orderId, req.userId],
      )
    ).rows[0];
    return res.json({ order });
  } catch (error) {
    if (error instanceof StripeConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/orders/:id/cancel-unpaid', auth, async (req, res, next) => {
  try {
    const orderId = z.string().uuid().parse(req.params.id);
    const owned = (
      await pool.query<{ id: string; stripe_checkout_session_id: string | null }>(
        `SELECT id, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND user_id=$2 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'`,
        [orderId, req.userId],
      )
    ).rows[0];
    if (!owned) return res.status(404).json({ error: 'Unpaid Stripe order not found' });
    // Close the hosted checkout page first. Otherwise the customer could go back to the
    // Stripe tab and pay for an order that has already been cancelled.
    if (owned.stripe_checkout_session_id) {
      const session = await expireCheckoutSession(owned.stripe_checkout_session_id);
      if (session && (session.payment_status === 'paid' || session.payment_status === 'no_payment_required')) {
        completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
        return res.status(409).json({ error: 'This order was already paid, so it was not cancelled.' });
      }
    }
    const notificationId = await cancelUnpaidStripeOrder(orderId, 'Stripe checkout was cancelled.');
    if (notificationId) void dispatchNotification(notificationId);
    return res.status(204).end();
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/orders', auth, async (req, res, next) => {
  try {
    const body = checkoutSchema.parse(req.body);
    if (body.paymentMethod === 'STRIPE' && !isStripeConfigured()) {
      return res.status(503).json({ error: 'Stripe checkout is not configured on the server.' });
    }
    const order = await tx(async (client) => {
      const calculatedLines: Array<{ menuItemId: string; itemName: string; unitPriceCents: number; quantity: number; selections: unknown[]; lineTotalCents: number }> = [];
      let restaurantId: string | undefined;
      let restaurantName = 'Mahbub restaurant';
      let minimumOrderCents = 0;
      const customer = (await client.query<{ email: string }>('SELECT email FROM users WHERE id=$1', [req.userId])).rows[0];
      const address = (
        await client.query(
          `SELECT label, recipient_name AS "recipientName", phone, line1, line2, city, state, postal_code AS "postalCode", country,
                  latitude, longitude
           FROM addresses WHERE id=$1 AND user_id=$2`,
          [body.addressId, req.userId],
        )
      ).rows[0];
      if (!address) throw new OrderValidationError('Choose one of your saved delivery addresses before checkout');
      // Coordinates let the rider route use the exact pin. Drop them when the address has none.
      if (address.latitude === null || address.longitude === null) {
        delete address.latitude;
        delete address.longitude;
      }

      for (const line of body.items) {
        const menuItem = (
          await client.query(
            `SELECT i.id, i.name, i.base_price_cents, i.is_available, c.is_available AS category_available,
                    r.id AS restaurant_id, r.name AS restaurant_name, r.status AS restaurant_status, r.minimum_order_cents,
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
        restaurantName = menuItem.restaurant_name || restaurantName;
        minimumOrderCents = Number(menuItem.minimum_order_cents);

        // One transaction client runs one query at a time, so these are awaited in sequence.
        const variationGroups = await client.query(`SELECT id, name, min_selections, max_selections FROM menu_item_variations WHERE menu_item_id=$1`, [menuItem.id]);
        const variationOptions = await client.query(`SELECT o.id, o.variation_id, o.name, o.price_delta_cents, o.is_available FROM menu_item_variation_options o JOIN menu_item_variations v ON v.id=o.variation_id WHERE v.menu_item_id=$1`, [menuItem.id]);
        const addOnGroups = await client.query(`SELECT id, name, min_selections, max_selections FROM menu_item_add_on_groups WHERE menu_item_id=$1`, [menuItem.id]);
        const addOns = await client.query(`SELECT a.id, a.add_on_group_id, a.name, a.price_cents, a.is_available FROM menu_item_add_ons a JOIN menu_item_add_on_groups g ON g.id=a.add_on_group_id WHERE g.menu_item_id=$1`, [menuItem.id]);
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
      const paymentStatus = body.paymentMethod === 'STRIPE' ? (totalCents > 0 ? 'UNPAID' : 'PAID') : 'NOT_REQUIRED';
      const created = (
        await client.query(
          `INSERT INTO orders(user_id, restaurant_id, status, subtotal_cents, discount_cents, coupon_code, delivery_address, total_cents, payment_method, payment_status, paid_at)
           VALUES($1, $2, 'PENDING', $3, $4, $5, $6, $7, $8, $9, CASE WHEN $9='PAID' THEN now() ELSE NULL END)
           RETURNING id, status, payment_method AS "paymentMethod", payment_status AS "paymentStatus", subtotal_cents AS "subtotalCents", discount_cents AS "discountCents", coupon_code AS "couponCode",
                     total_cents AS "totalCents", restaurant_id AS "restaurantId", created_at AS "createdAt", updated_at AS "updatedAt", paid_at AS "paidAt"`,
          [req.userId, restaurantId, subtotalCents, discountCents, couponCode, JSON.stringify(address), totalCents, body.paymentMethod, paymentStatus],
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
      await addOrderStatusEvent(client, created.id, 'PENDING', req.userId!, paymentStatus === 'UNPAID' ? 'Waiting for Stripe payment.' : undefined);
      const notificationId = paymentStatus === 'UNPAID'
        ? undefined
        : await queueOrderNotification(client, created.id, 'ORDER_PLACED', req.userId);
      return {
        ...created,
        notificationId,
        restaurantName,
        customerEmail: customer?.email,
        itemSummary: calculatedLines.map((line) => `${line.quantity}× ${line.itemName}`).join(', '),
        needsCheckout: paymentStatus === 'UNPAID',
      };
    });
    if (order.needsCheckout) {
      try {
        const session = await createOrderCheckoutSession({
          orderId: order.id,
          userId: req.userId!,
          email: order.customerEmail || '',
          restaurantName: order.restaurantName,
          totalCents: order.totalCents,
          itemSummary: order.itemSummary,
        });
        await pool.query(
          'UPDATE orders SET stripe_checkout_session_id=$2, updated_at=now() WHERE id=$1',
          [order.id, session.sessionId],
        );
        return res.status(201).json({ order, checkoutUrl: session.url });
      } catch (error) {
        const notificationId = await cancelUnpaidStripeOrder(order.id, 'Stripe checkout could not be started.');
        if (notificationId) void dispatchNotification(notificationId);
        if (error instanceof StripeConfigError) return res.status(503).json({ error: error.message });
        console.error('Stripe checkout session failed', error);
        return res.status(502).json({ error: 'Unable to start Stripe checkout. Please try again.' });
      }
    }
    if (order.notificationId) void dispatchNotification(order.notificationId);
    return res.status(201).json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.get('/owner/analytics', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const query = z.object({
      restaurantId: z.string().uuid().optional(),
      range: analyticsRangeSchema,
    }).parse(req.query);
    const restaurantId = await ownedRestaurantId(req.userId!, query.restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const analytics = await getOwnerAnalytics(pool, restaurantId, query.range);
    if (!analytics) return res.status(404).json({ error: 'Restaurant profile not found' });
    return res.json(analytics);
  } catch (error) {
    next(error);
  }
});

router.get('/owner/analytics/export', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const query = z.object({
      restaurantId: z.string().uuid().optional(),
      range: analyticsRangeSchema,
    }).parse(req.query);
    const restaurantId = await ownedRestaurantId(req.userId!, query.restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const analytics = await getOwnerAnalytics(pool, restaurantId, query.range);
    if (!analytics) return res.status(404).json({ error: 'Restaurant profile not found' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mahbub-owner-analytics-${query.range}.csv"`);
    return res.send(formatOwnerAnalyticsCsv(analytics));
  } catch (error) {
    next(error);
  }
});

router.get('/owner/orders', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrders();
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const orders = await pool.query(
      `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress",
              o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              customer.full_name AS "customerName", customer.phone AS "customerPhone",
              COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity, 'lineTotalCents', oi.line_total_cents) ORDER BY oi.created_at)
                        FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       JOIN users customer ON customer.id=o.user_id
       WHERE o.restaurant_id=$1
         AND o.payment_status <> 'UNPAID'
         -- Owners only see customers' details for orders placed while they managed the restaurant.
         AND o.created_at >= COALESCE(r.owner_assigned_at, r.created_at)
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
    const orderId = z.string().uuid().parse(req.params.id);
    const order = await tx(async (client) => {
      const current = (
        await client.query<{ id: string; user_id: string; status: string; payment_method: string; payment_status: string }>(
          `SELECT o.id, o.user_id, o.status, o.payment_method, o.payment_status
           FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
           WHERE o.id=$1 AND o.restaurant_id=$2 AND o.created_at >= COALESCE(r.owner_assigned_at, r.created_at)
           FOR UPDATE OF o`,
          [orderId, restaurantId],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.payment_status === 'UNPAID') throw new OrderValidationError('This order is still waiting for Stripe payment');
      if (current.status !== transition.from) throw new OrderValidationError(`This order cannot be marked ${transition.to.toLowerCase()} right now`);
      // Rejecting a card order refunds the customer, and any redeemed loyalty reward is returned.
      const refundsPayment = transition.to === 'CANCELLED' && current.payment_method === 'STRIPE' && current.payment_status === 'PAID';
      const updated = (
        await client.query(
          `UPDATE orders SET status=$2, payment_status=CASE WHEN $3 THEN 'REFUND_PENDING' ELSE payment_status END, updated_at=now()
           WHERE id=$1
           RETURNING id, status, payment_status AS "paymentStatus", updated_at AS "updatedAt"`,
          [current.id, transition.to, refundsPayment],
        )
      ).rows[0];
      if (transition.to === 'CANCELLED') await restoreLoyaltyRewardForOrder(client, current.id);
      await addOrderStatusEvent(client, current.id, transition.to, req.userId!, body.note);
      const notificationId = transition.to === 'CONFIRMED'
        ? await queueOrderNotification(client, current.id, 'ORDER_ACCEPTED', req.userId)
        : transition.to === 'CANCELLED'
          ? await queueOrderNotification(client, current.id, 'ORDER_CANCELLED', req.userId, body.note)
          : undefined;
      return { ...updated, notificationId, refundsPayment };
    });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const { notificationId, refundsPayment, ...publicOrder } = order;
    if (notificationId) void dispatchNotification(notificationId);
    if (refundsPayment) void refundStripeOrder(publicOrder.id);
    return res.json({ order: publicOrder });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.get('/rider/profile', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    return res.json({ profile: await riderProfile(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.put('/rider/profile', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderProfileUpdateSchema.parse(req.body);
    await tx(async (client) => {
      await client.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
      const current = await lockRiderVerificationProfile(client, req.userId!);
      const detailsChanged = current
        && (current.emergencyContactName !== body.emergencyContactName || current.emergencyContactPhone !== body.emergencyContactPhone);
      await client.query(
        `UPDATE rider_profiles SET emergency_contact_name=$2, emergency_contact_phone=$3, updated_at=now()
         WHERE user_id=$1`,
        [req.userId, body.emergencyContactName, body.emergencyContactPhone],
      );
      if (detailsChanged && (current.verificationStatus === 'PENDING' || current.verificationStatus === 'APPROVED')) {
        await resetRiderVerification(client, req.userId!, 'Your emergency contact details changed. Submit your verification documents again for a new review.');
      }
    });
    return res.json({ profile: await riderProfile(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/vehicles', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const vehicles = await pool.query(
      `SELECT id, vehicle_type AS "vehicleType", plate_number AS "plateNumber", make, model, colour,
              capacity_kg AS "capacityKg", is_active AS "isActive", updated_at AS "updatedAt"
       FROM rider_vehicles WHERE rider_user_id=$1 AND vehicle_type IN ('SCOOTER','MOTORCYCLE') ORDER BY is_active DESC, updated_at DESC`,
      [req.userId],
    );
    return res.json({ vehicles: vehicles.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/vehicles', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderVehicleSchema.parse(req.body);
    const vehicle = await tx(async (client) => {
      await client.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
      const profile = await lockRiderVerificationProfile(client, req.userId!);
      if (body.isActive) await client.query('UPDATE rider_vehicles SET is_active=false, updated_at=now() WHERE rider_user_id=$1 AND is_active=true', [req.userId]);
      const created = (
        await client.query(
          `INSERT INTO rider_vehicles(rider_user_id, vehicle_type, plate_number, make, model, colour, capacity_kg, is_active)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id, vehicle_type AS "vehicleType", plate_number AS "plateNumber", make, model, colour,
                     capacity_kg AS "capacityKg", is_active AS "isActive", updated_at AS "updatedAt"`,
          [req.userId, body.vehicleType, body.plateNumber || null, body.make || null, body.model || null, body.colour || null, body.capacityKg || null, body.isActive],
        )
      ).rows[0];
      if (body.isActive && (profile?.verificationStatus === 'PENDING' || profile?.verificationStatus === 'APPROVED')) {
        await resetRiderVerification(client, req.userId!, 'Your active delivery vehicle changed. Submit your verification documents again for a new review.');
      }
      return created;
    });
    return res.status(201).json({ vehicle });
  } catch (error) {
    next(error);
  }
});

router.put('/rider/vehicles/:id', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderVehicleSchema.parse(req.body);
    const vehicle = await tx(async (client) => {
      await client.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
      const profile = await lockRiderVerificationProfile(client, req.userId!);
      const target = (
        await client.query<RiderVehicleMutationRecord>(
          `SELECT id, vehicle_type AS "vehicleType", plate_number AS "plateNumber", make, model, colour,
                  capacity_kg AS "capacityKg", is_active AS "isActive"
           FROM rider_vehicles WHERE id=$1 AND rider_user_id=$2 FOR UPDATE`,
          [req.params.id, req.userId],
        )
      ).rows[0];
      if (!target) return undefined;
      const active = (
        await client.query<RiderVehicleMutationRecord>(
          `SELECT id, vehicle_type AS "vehicleType", plate_number AS "plateNumber", make, model, colour,
                  capacity_kg AS "capacityKg", is_active AS "isActive"
           FROM rider_vehicles WHERE rider_user_id=$1 AND is_active=true FOR UPDATE`,
          [req.userId],
        )
      ).rows[0];
      const activeVehicleChanged = (body.isActive && active?.id !== target.id)
        || (active?.id === target.id && (!body.isActive || hasActiveVehicleDetailsChanged(target, body)));
      if (body.isActive) await client.query('UPDATE rider_vehicles SET is_active=false, updated_at=now() WHERE rider_user_id=$1 AND id<>$2 AND is_active=true', [req.userId, req.params.id]);
      const updated = (
        await client.query(
          `UPDATE rider_vehicles SET vehicle_type=$3, plate_number=$4, make=$5, model=$6, colour=$7, capacity_kg=$8, is_active=$9, updated_at=now()
           WHERE id=$1 AND rider_user_id=$2
           RETURNING id, vehicle_type AS "vehicleType", plate_number AS "plateNumber", make, model, colour,
                     capacity_kg AS "capacityKg", is_active AS "isActive", updated_at AS "updatedAt"`,
          [req.params.id, req.userId, body.vehicleType, body.plateNumber || null, body.make || null, body.model || null, body.colour || null, body.capacityKg || null, body.isActive],
        )
      ).rows[0];
      if (activeVehicleChanged && (profile?.verificationStatus === 'PENDING' || profile?.verificationStatus === 'APPROVED')) {
        await resetRiderVerification(client, req.userId!, 'Your active delivery vehicle changed. Submit your verification documents again for a new review.');
      }
      return updated;
    });
    if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });
    return res.json({ vehicle });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/verification', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const [profile, documents] = await Promise.all([
      riderProfile(req.userId!),
      pool.query(
        `SELECT id, document_type AS "documentType", status, expires_at AS "expiresAt", review_note AS "reviewNote",
                reviewed_at AS "reviewedAt", created_at AS "createdAt", updated_at AS "updatedAt"
         FROM rider_verification_documents WHERE rider_user_id=$1 ORDER BY created_at`,
        [req.userId],
      ),
    ]);
    return res.json({ profile, documents: documents.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/verification/submit', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderVerificationSubmissionSchema.parse(req.body);
    // Identity documents are private files: only signed, short-lived links ever reach a browser.
    const uploads = await StagedUploads.stage(
      Object.fromEntries(body.documents.map((document, index) => [`document${index}`, document.documentUrl])),
      'private',
    );
    let outcome: { error?: string; replaced: Array<string | null> };
    try {
      outcome = await tx(async (client) => {
        await client.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
        const profile = await lockRiderVerificationProfile(client, req.userId!);
        if (!profile) return { error: 'Rider verification profile not found', replaced: [] };
        if (profile.verificationStatus === 'SUSPENDED') return { error: riderSuspendedError, replaced: [] };
        const prerequisiteError = riderVerificationPrerequisiteError(profile);
        if (prerequisiteError) return { error: prerequisiteError, replaced: [] };
        const replaced: Array<string | null> = [];
        for (const [index, document] of body.documents.entries()) {
          const documentRef = uploads.take(`document${index}`);
          if (!documentRef) throw new OrderValidationError('Upload a PNG, JPEG, or WebP image');
          const previous = (
            await client.query<{ document_url: string }>(
              'SELECT document_url FROM rider_verification_documents WHERE rider_user_id=$1 AND document_type=$2 FOR UPDATE',
              [req.userId, document.documentType],
            )
          ).rows[0];
          await client.query(
            `INSERT INTO rider_verification_documents(rider_user_id, document_type, document_url, status, expires_at)
             VALUES($1,$2,$3,'PENDING',$4)
             ON CONFLICT (rider_user_id, document_type) DO UPDATE
             SET document_url=EXCLUDED.document_url, status='PENDING', expires_at=EXCLUDED.expires_at,
                 reviewed_by_user_id=NULL, reviewed_at=NULL, review_note=NULL, updated_at=now()`,
            [req.userId, document.documentType, documentRef, document.expiresAt || null],
          );
          replaced.push(previous?.document_url ?? null);
        }
        await client.query(
          `UPDATE rider_profiles SET verification_status='PENDING', availability_status='OFFLINE',
                                     verification_submitted_at=now(), verified_at=NULL, verified_by_user_id=NULL,
                                     verification_note=NULL, updated_at=now() WHERE user_id=$1`,
          [req.userId],
        );
        return { replaced };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    // Removes the uploaded file when a check failed before it was used.
    await uploads.settle();
    if (outcome.error) return res.status(409).json({ error: outcome.error });
    await deleteStoredFiles(outcome.replaced);
    return res.json({ profile: await riderProfile(req.userId!), message: 'Verification documents submitted for review.' });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.delete('/rider/verification/documents/:documentId', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const documentId = z.string().uuid().parse(req.params.documentId);
    const deleted = await tx(async (client) => {
      const profile = await lockRiderVerificationProfile(client, req.userId!);
      if (profile?.verificationStatus === 'SUSPENDED') return 'SUSPENDED' as const;
      const document = (
        await client.query<{ id: string; document_url: string }>(
          'DELETE FROM rider_verification_documents WHERE id=$1 AND rider_user_id=$2 RETURNING id, document_url',
          [documentId, req.userId],
        )
      ).rows[0];
      if (!document) return undefined;
      await resetRiderVerification(client, req.userId!, 'A verification document was removed. Submit the required documents again for a new review.');
      return document;
    });
    if (deleted === 'SUSPENDED') return res.status(409).json({ error: riderSuspendedError });
    if (!deleted) return res.status(404).json({ error: 'Verification document not found' });
    await deleteStoredFiles([deleted.document_url]);
    return res.json({ profile: await riderProfile(req.userId!), message: 'Document removed. Rider verification must be submitted again.' });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/verification/cancel', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderVerificationCancellationSchema.parse(req.body || {});
    const outcome = await tx(async (client) => {
      await client.query('INSERT INTO rider_profiles(user_id) VALUES($1) ON CONFLICT (user_id) DO NOTHING', [req.userId]);
      // A suspension is an operations decision. Resetting to DRAFT here would erase it.
      const profile = await lockRiderVerificationProfile(client, req.userId!);
      if (profile?.verificationStatus === 'SUSPENDED') return { suspended: true, removed: [] };
      const removed = await client.query<{ document_url: string }>(
        'DELETE FROM rider_verification_documents WHERE rider_user_id=$1 RETURNING document_url',
        [req.userId],
      );
      await resetRiderVerification(
        client,
        req.userId!,
        body.note || 'Verification was cancelled and its uploaded documents were cleared. Submit new documents to verify again.',
      );
      return { suspended: false, removed: removed.rows.map((row) => row.document_url) };
    });
    if (outcome.suspended) return res.status(409).json({ error: riderSuspendedError });
    await deleteStoredFiles(outcome.removed);
    return res.json({ profile: await riderProfile(req.userId!), message: 'Verification cancelled. Submit new documents for approval.' });
  } catch (error) {
    next(error);
  }
});

router.patch('/rider/availability', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const status = z.object({ status: riderAvailabilitySchema }).parse(req.body).status;
    const profile = await riderProfile(req.userId!);
    if (status === 'ON_DELIVERY') return res.status(400).json({ error: 'Delivery status is set automatically when an order is picked up' });
    if (status === 'ONLINE') {
      const eligibilityError = riderEligibilityError(profile);
      if (eligibilityError) return res.status(409).json({ error: eligibilityError });
    }
    if (status === 'OFFLINE') {
      const active = await pool.query("SELECT 1 FROM orders WHERE rider_user_id=$1 AND status='PICKED_UP' LIMIT 1", [req.userId]);
      if (active.rowCount) return res.status(409).json({ error: 'Complete your active delivery before going offline' });
    }
    // Re-check the conditions in the UPDATE itself: a suspension or a pickup can commit
    // between the checks above and this write.
    const updated = await pool.query(
      `UPDATE rider_profiles SET availability_status=$2, updated_at=now()
       WHERE user_id=$1
         AND ($2 <> 'ONLINE' OR verification_status='APPROVED')
         AND NOT EXISTS (SELECT 1 FROM orders WHERE rider_user_id=$1 AND status='PICKED_UP')`,
      [req.userId, status],
    );
    if (!updated.rowCount) {
      return res.status(409).json({ error: 'Your status changed while updating. Refresh the dashboard and try again.' });
    }
    return res.json({ profile: await riderProfile(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/location', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const body = riderLocationSchema.parse(req.body);
    await ensureRiderProfile(req.userId!);
    await tx(async (client) => {
      await client.query(
        `UPDATE rider_profiles SET current_latitude=$2, current_longitude=$3, current_location_accuracy_meters=$4,
                                   current_location_at=now(), updated_at=now() WHERE user_id=$1`,
        [req.userId, body.latitude, body.longitude, body.accuracyMeters ?? null],
      );
      await client.query(
        `INSERT INTO rider_location_history(rider_user_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [req.userId, body.latitude, body.longitude, body.accuracyMeters ?? null, body.headingDegrees ?? null, body.speedMps ?? null],
      );
    });
    return res.json({ profile: await riderProfile(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/orders/available', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const profile = await riderProfile(req.userId!);
    const eligibilityError = riderEligibilityError(profile);
    if (eligibilityError || profile.availabilityStatus !== 'ONLINE') {
      return res.json({ orders: [], profile, availabilityReason: eligibilityError || 'Switch online to receive ready orders.' });
    }
    return res.json({ orders: await availableRiderOrders(), profile });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/orders/active', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    return res.json({ orders: await activeRiderOrders(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/orders/:id/route', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const order = (
      await pool.query<{ id: string; status: string; delivery_address: Record<string, unknown> | null; restaurant_address: string | null }>(
        `SELECT o.id, o.status, o.delivery_address, r.address AS restaurant_address
         FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
         WHERE o.id=$1 AND o.rider_user_id=$2 AND o.status='PICKED_UP'`,
        [req.params.id, req.userId],
      )
    ).rows[0];
    if (!order) return res.status(404).json({ error: 'Assigned active delivery not found' });
    const address = order.delivery_address || {};
    const latitude = typeof address.latitude === 'number' ? address.latitude : undefined;
    const longitude = typeof address.longitude === 'number' ? address.longitude : undefined;
    const destination = latitude !== undefined && longitude !== undefined
      ? `${latitude},${longitude}`
      : [address.line1, address.line2, address.city, address.state, address.postalCode, address.country].filter(Boolean).join(', ');
    if (!destination) return res.status(409).json({ error: 'This delivery has no routable address' });
    const profile = await riderProfile(req.userId!);
    const origin = profile.currentLatitude !== null && profile.currentLongitude !== null
      ? `${profile.currentLatitude},${profile.currentLongitude}`
      : (order.restaurant_address || 'Kuala Lumpur, Malaysia');
    return res.json({
      orderId: order.id,
      origin,
      destination,
      routeUrl: mapsDirectionsUrl(origin, destination),
      routeProvider: 'Google Maps',
      routeNote: 'Live traffic and turn-by-turn routing are calculated by Google Maps after handoff.',
    });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/earnings', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const period = z.enum(['TODAY', 'WEEK', 'MONTH']).default('WEEK').parse(req.query.period);
    const interval = { TODAY: '1 day', WEEK: '7 days', MONTH: '30 days' }[period];
    const [summary, earnings, earningPolicy] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(gross_cents), 0)::int AS "grossCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='PENDING'), 0)::int AS "pendingCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='PAID'), 0)::int AS "paidCents",
                COUNT(*)::int AS "deliveryCount"
         FROM rider_earnings WHERE rider_user_id=$1 AND earned_at >= now() - $2::interval`,
        [req.userId, interval],
      ),
      pool.query(
        `SELECT e.id, e.order_id AS "orderId", e.base_cents AS "baseCents", e.variable_cents AS "variableCents",
                e.gross_cents AS "grossCents", e.payout_status AS "payoutStatus", e.earned_at AS "earnedAt",
                r.name AS "restaurantName"
         FROM rider_earnings e
         JOIN orders o ON o.id=e.order_id
         LEFT JOIN restaurants r ON r.id=o.restaurant_id
         WHERE e.rider_user_id=$1 AND e.earned_at >= now() - $2::interval
         ORDER BY e.earned_at DESC LIMIT 100`,
        [req.userId, interval],
      ),
      riderPayoutPolicy(),
    ]);
    return res.json({ period, summary: summary.rows[0], earnings: earnings.rows, earningPolicy });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/trips', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const trips = await pool.query(
      `SELECT to_char(date_trunc('day', o.updated_at), 'YYYY-MM-DD') AS date,
              COUNT(*)::int AS "tripCount", COALESCE(SUM(e.gross_cents), 0)::int AS "grossCents",
              MIN(o.created_at) AS "firstOrderAt", MAX(o.updated_at) AS "lastDeliveredAt"
       FROM orders o
       LEFT JOIN rider_earnings e ON e.order_id=o.id
       WHERE o.rider_user_id=$1 AND o.status='DELIVERED' AND o.updated_at >= now() - interval '30 days'
       GROUP BY date_trunc('day', o.updated_at)
       ORDER BY date_trunc('day', o.updated_at) DESC`,
      [req.userId],
    );
    return res.json({ trips: trips.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/rider/dashboard', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const profile = await riderProfile(req.userId!);
    const eligibilityError = riderEligibilityError(profile);
    const [active, available, earnings, trips, documents, recentEarnings, earningPolicy] = await Promise.all([
      activeRiderOrders(req.userId!),
      !eligibilityError && profile.availabilityStatus === 'ONLINE' ? availableRiderOrders() : Promise.resolve([]),
      pool.query(
        `SELECT COALESCE(SUM(gross_cents) FILTER (WHERE earned_at >= date_trunc('day', now())), 0)::int AS "todayGrossCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE earned_at >= date_trunc('week', now())), 0)::int AS "weekGrossCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='PENDING'), 0)::int AS "pendingCents",
                COUNT(*) FILTER (WHERE earned_at >= date_trunc('day', now()))::int AS "todayTripCount"
         FROM rider_earnings WHERE rider_user_id=$1`,
        [req.userId],
      ),
      pool.query(
        `SELECT to_char(date_trunc('day', o.updated_at), 'YYYY-MM-DD') AS date, COUNT(*)::int AS "tripCount",
                COALESCE(SUM(e.gross_cents), 0)::int AS "grossCents"
         FROM orders o LEFT JOIN rider_earnings e ON e.order_id=o.id
         WHERE o.rider_user_id=$1 AND o.status='DELIVERED' AND o.updated_at >= now() - interval '7 days'
         GROUP BY date_trunc('day', o.updated_at) ORDER BY date_trunc('day', o.updated_at) DESC`,
        [req.userId],
      ),
      pool.query(
        `SELECT id, document_type AS "documentType", status, expires_at AS "expiresAt", review_note AS "reviewNote", created_at AS "createdAt"
         FROM rider_verification_documents WHERE rider_user_id=$1 ORDER BY created_at`,
        [req.userId],
      ),
      pool.query(
        `SELECT e.id, e.order_id AS "orderId", e.base_cents AS "baseCents", e.variable_cents AS "variableCents",
                e.gross_cents AS "grossCents", e.payout_status AS "payoutStatus", e.earned_at AS "earnedAt",
                r.name AS "restaurantName"
         FROM rider_earnings e
         JOIN orders o ON o.id=e.order_id
         LEFT JOIN restaurants r ON r.id=o.restaurant_id
         WHERE e.rider_user_id=$1 ORDER BY e.earned_at DESC LIMIT 20`,
        [req.userId],
      ),
      riderPayoutPolicy(),
    ]);
    return res.json({
      profile,
      activeOrders: active,
      availableOrders: available,
      availabilityReason: eligibilityError || (profile.availabilityStatus !== 'ONLINE' ? 'Switch online to receive ready orders.' : null),
      earnings: earnings.rows[0],
      trips: trips.rows,
      documents: documents.rows,
      recentEarnings: recentEarnings.rows,
      earningPolicy,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/rider/orders/:id/pickup', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    await ensureRiderProfile(req.userId!);
    const order = await tx(async (client) => {
      const profile = (
        await client.query<{ verification_status: string; availability_status: string; active_vehicle_id: string | null }>(
          `SELECT rp.verification_status, rp.availability_status,
                  (SELECT rv.id FROM rider_vehicles rv WHERE rv.rider_user_id=rp.user_id AND rv.is_active=true LIMIT 1) AS active_vehicle_id
           FROM rider_profiles rp WHERE rp.user_id=$1 FOR UPDATE`,
          [req.userId],
        )
      ).rows[0];
      if (!profile || profile.verification_status !== 'APPROVED' || !profile.active_vehicle_id) {
        throw new OrderValidationError('Approved verification and an active vehicle are required before accepting deliveries');
      }
      if (profile.availability_status !== 'ONLINE') throw new OrderValidationError('Switch online before accepting a delivery');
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
      await client.query("UPDATE rider_profiles SET availability_status='ON_DELIVERY', updated_at=now() WHERE user_id=$1", [req.userId]);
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
    const body = deliveryCompletionSchema.parse(req.body);
    // The proof photo is a private file, written before the transaction and removed again
    // if the delivery cannot be recorded.
    const uploads = await StagedUploads.stage({ proof: body.proofImageUrl }, 'private');
    let order;
    try {
      order = await tx(async (client) => {
        const current = (
          await client.query<{ id: string; user_id: string; total_cents: number; status: string }>(
            "SELECT id, user_id, total_cents, status FROM orders WHERE id=$1 AND rider_user_id=$2 FOR UPDATE",
            [req.params.id, req.userId],
          )
        ).rows[0];
        if (!current) return undefined;
        if (current.status !== 'PICKED_UP') throw new OrderValidationError('Only picked-up orders can be delivered');
        if (body.location) {
          await client.query(
            `UPDATE rider_profiles SET current_latitude=$2, current_longitude=$3, current_location_accuracy_meters=$4,
                                       current_location_at=now(), updated_at=now() WHERE user_id=$1`,
            [req.userId, body.location.latitude, body.location.longitude, body.location.accuracyMeters ?? null],
          );
          await client.query(
            `INSERT INTO rider_location_history(rider_user_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [req.userId, body.location.latitude, body.location.longitude, body.location.accuracyMeters ?? null, body.location.headingDegrees ?? null, body.location.speedMps ?? null],
          );
        }
        await client.query(
          `INSERT INTO delivery_proofs(order_id, rider_user_id, proof_url, recipient_name, note, latitude, longitude)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [current.id, req.userId, uploads.take('proof'), body.recipientName || null, body.note || null, body.location?.latitude ?? null, body.location?.longitude ?? null],
        );
        const earningPolicy = await riderPayoutPolicy(client);
        const baseCents = earningPolicy.baseCents;
        const variableCents = Math.round(Number(current.total_cents) * earningPolicy.percentage / 100);
        const earning = (
          await client.query(
            `INSERT INTO rider_earnings(order_id, rider_user_id, base_cents, variable_cents, gross_cents)
             VALUES($1,$2,$3,$4,$5)
             RETURNING id, gross_cents AS "grossCents", payout_status AS "payoutStatus", earned_at AS "earnedAt"`,
            [current.id, req.userId, baseCents, variableCents, baseCents + variableCents],
          )
        ).rows[0];
        const updated = (
          await client.query(
            `UPDATE orders SET status='DELIVERED', updated_at=now() WHERE id=$1
             RETURNING id, status, updated_at AS "updatedAt"`,
            [current.id],
          )
        ).rows[0];
        await client.query(
          "UPDATE rider_profiles SET availability_status=CASE WHEN verification_status='APPROVED' THEN 'ONLINE' ELSE 'OFFLINE' END, updated_at=now() WHERE user_id=$1",
          [req.userId],
        );
        await addOrderStatusEvent(client, current.id, 'DELIVERED', req.userId!, 'Delivery proof recorded.');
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
        return { ...updated, earning, notificationIds: [notificationId, rewardNotificationId].filter((id): id is string => Boolean(id)) };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    await uploads.settle();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    for (const notificationId of order.notificationIds) void dispatchNotification(notificationId);
    return res.json({ order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.get('/admin/rider-payout-policy', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    return res.json({ policy: await riderPayoutPolicy() });
  } catch (error) {
    next(error);
  }
});

router.put('/admin/rider-payout-policy', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const body = riderPayoutPolicySchema.parse(req.body);
    // The database stores percentage with two decimal places. Normalising here
    // makes the exact value returned to the authority screen predictable.
    const percentage = Math.round(body.percentage * 100) / 100;
    const result = await pool.query<RiderPayoutPolicyRecord>(
      `INSERT INTO rider_payout_policy(singleton, base_cents, percentage, updated_by_user_id)
       VALUES(true, $1, $2, $3)
       ON CONFLICT (singleton) DO UPDATE
       SET base_cents=EXCLUDED.base_cents, percentage=EXCLUDED.percentage,
           updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()
       RETURNING base_cents AS "baseCents", percentage, updated_at AS "updatedAt",
                 updated_by_user_id AS "updatedByUserId"`,
      [body.baseCents, percentage, req.userId],
    );
    return res.json({ policy: formatRiderPayoutPolicy(result.rows[0]) });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/rider-payouts', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const query = riderPayoutQueueQuerySchema.parse(req.query);
    const [policy, summary, payouts] = await Promise.all([
      riderPayoutPolicy(),
      pool.query(
        `SELECT
           COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='PENDING'), 0)::int AS "pendingCents",
           COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='APPROVED'), 0)::int AS "approvedCents",
           COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='PAID'), 0)::int AS "paidCents",
           COALESCE(SUM(gross_cents) FILTER (WHERE payout_status='VOID'), 0)::int AS "voidCents",
           COUNT(*) FILTER (WHERE payout_status='PENDING')::int AS "pendingCount",
           COUNT(*) FILTER (WHERE payout_status='APPROVED')::int AS "approvedCount",
           COUNT(*) FILTER (WHERE payout_status='PAID')::int AS "paidCount",
           COUNT(*) FILTER (WHERE payout_status='VOID')::int AS "voidCount"
         FROM rider_earnings`,
      ),
      pool.query(
        `SELECT e.id, e.order_id AS "orderId", e.rider_user_id AS "riderUserId",
                rider.full_name AS "riderName", rider.email AS "riderEmail",
                restaurant.name AS "restaurantName", e.base_cents AS "baseCents",
                e.variable_cents AS "variableCents", e.gross_cents AS "grossCents",
                e.payout_status AS "payoutStatus", e.earned_at AS "earnedAt",
                e.approved_at AS "approvedAt", e.paid_at AS "paidAt",
                e.voided_at AS "voidedAt", e.payout_reference AS "payoutReference",
                e.payout_note AS "payoutNote", e.approved_by_user_id AS "approvedByUserId",
                e.paid_by_user_id AS "paidByUserId", e.voided_by_user_id AS "voidedByUserId"
         FROM rider_earnings e
         JOIN users rider ON rider.id=e.rider_user_id
         JOIN orders o ON o.id=e.order_id
         LEFT JOIN restaurants restaurant ON restaurant.id=o.restaurant_id
         WHERE ($1::text IS NULL OR e.payout_status=$1)
           AND ($2::uuid IS NULL OR e.rider_user_id=$2)
         ORDER BY CASE e.payout_status WHEN 'PENDING' THEN 0 WHEN 'APPROVED' THEN 1 WHEN 'PAID' THEN 2 ELSE 3 END,
                  e.earned_at ASC
         LIMIT $3`,
        [query.status || null, query.riderUserId || null, query.limit],
      ),
    ]);
    return res.json({ policy, summary: summary.rows[0], payouts: payouts.rows });
  } catch (error) {
    next(error);
  }
});

router.patch('/admin/rider-payouts/:id', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const payoutId = z.string().uuid().parse(req.params.id);
    const body = riderPayoutUpdateSchema.parse(req.body);
    const result = await tx(async (client) => {
      const current = (
        await client.query<{ payoutStatus: 'PENDING' | 'APPROVED' | 'PAID' | 'VOID' }>(
          'SELECT payout_status AS "payoutStatus" FROM rider_earnings WHERE id=$1 FOR UPDATE',
          [payoutId],
        )
      ).rows[0];
      if (!current) return { kind: 'NOT_FOUND' as const };

      const canUpdate = body.status === 'APPROVED'
        ? current.payoutStatus === 'PENDING'
        : body.status === 'PAID'
          ? current.payoutStatus === 'APPROVED'
          : current.payoutStatus === 'PENDING' || current.payoutStatus === 'APPROVED';
      if (!canUpdate) {
        return {
          kind: 'CONFLICT' as const,
          error: `A payout in ${current.payoutStatus.toLowerCase()} status cannot be changed to ${body.status.toLowerCase()}.`,
        };
      }

      if (body.status === 'APPROVED') {
        await client.query(
          `UPDATE rider_earnings
           SET payout_status='APPROVED', approved_at=now(), approved_by_user_id=$2,
               payout_reference=COALESCE($3, payout_reference),
               payout_note=COALESCE($4, payout_note), updated_at=now()
           WHERE id=$1`,
          [payoutId, req.userId, body.reference || null, body.note || null],
        );
      } else if (body.status === 'PAID') {
        await client.query(
          `UPDATE rider_earnings
           SET payout_status='PAID', paid_at=now(), paid_by_user_id=$2,
               payout_reference=COALESCE($3, payout_reference),
               payout_note=COALESCE($4, payout_note), updated_at=now()
           WHERE id=$1`,
          [payoutId, req.userId, body.reference || null, body.note || null],
        );
      } else {
        await client.query(
          `UPDATE rider_earnings
           SET payout_status='VOID', voided_at=now(), voided_by_user_id=$2,
               payout_reference=COALESCE($3, payout_reference),
               payout_note=COALESCE($4, payout_note), updated_at=now()
           WHERE id=$1`,
          [payoutId, req.userId, body.reference || null, body.note || null],
        );
      }

      const payout = (
        await client.query(
          `SELECT e.id, e.order_id AS "orderId", e.rider_user_id AS "riderUserId",
                  rider.full_name AS "riderName", rider.email AS "riderEmail",
                  restaurant.name AS "restaurantName", e.base_cents AS "baseCents",
                  e.variable_cents AS "variableCents", e.gross_cents AS "grossCents",
                  e.payout_status AS "payoutStatus", e.earned_at AS "earnedAt",
                  e.approved_at AS "approvedAt", e.paid_at AS "paidAt",
                  e.voided_at AS "voidedAt", e.payout_reference AS "payoutReference",
                  e.payout_note AS "payoutNote", e.approved_by_user_id AS "approvedByUserId",
                  e.paid_by_user_id AS "paidByUserId", e.voided_by_user_id AS "voidedByUserId"
           FROM rider_earnings e
           JOIN users rider ON rider.id=e.rider_user_id
           JOIN orders o ON o.id=e.order_id
           LEFT JOIN restaurants restaurant ON restaurant.id=o.restaurant_id
           WHERE e.id=$1`,
          [payoutId],
        )
      ).rows[0];
      return { kind: 'OK' as const, payout };
    });
    if (result.kind === 'NOT_FOUND') return res.status(404).json({ error: 'Rider payout was not found' });
    if (result.kind === 'CONFLICT') return res.status(409).json({ error: result.error });
    return res.json({ payout: result.payout });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/riders', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    await pool.query(
      `INSERT INTO rider_profiles(user_id)
       SELECT id FROM users WHERE role='RIDER'
       ON CONFLICT (user_id) DO NOTHING`,
    );
    const riders = await pool.query(
      `SELECT u.id, u.full_name AS "fullName", u.email, u.phone, rp.verification_status AS "verificationStatus",
              rp.availability_status AS "availabilityStatus", rp.verification_submitted_at AS "verificationSubmittedAt",
              rp.verified_at AS "verifiedAt", rp.verification_note AS "verificationNote",
              COALESCE((SELECT json_agg(json_build_object('id', d.id, 'documentType', d.document_type, 'documentUrl', d.document_url,
                                                          'status', d.status, 'expiresAt', d.expires_at, 'reviewNote', d.review_note,
                                                          'createdAt', d.created_at) ORDER BY d.created_at)
                        FROM rider_verification_documents d WHERE d.rider_user_id=u.id), '[]'::json) AS documents,
              (SELECT json_build_object('id', rv.id, 'vehicleType', rv.vehicle_type, 'plateNumber', rv.plate_number,
                                        'make', rv.make, 'model', rv.model, 'colour', rv.colour, 'isActive', rv.is_active)
               FROM rider_vehicles rv WHERE rv.rider_user_id=u.id AND rv.is_active=true AND rv.vehicle_type IN ('SCOOTER','MOTORCYCLE') LIMIT 1) AS "activeVehicle"
       FROM users u LEFT JOIN rider_profiles rp ON rp.user_id=u.id
       WHERE u.role='RIDER'
       ORDER BY CASE rp.verification_status WHEN 'PENDING' THEN 0 WHEN 'DRAFT' THEN 1 ELSE 2 END,
                rp.verification_submitted_at DESC NULLS LAST, u.created_at DESC`,
    );
    // Document links are signed and expire, so they only work for the administrator who loaded this list.
    return res.json({
      riders: riders.rows.map((rider) => ({
        ...rider,
        documents: (rider.documents as Array<{ documentUrl: string | null }>).map((document) => ({ ...document, documentUrl: presentFileUrl(document.documentUrl) })),
      })),
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/admin/riders/:userId/verification', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const userId = z.string().uuid().parse(req.params.userId);
    const body = riderVerificationReviewSchema.parse(req.body);
    const rider = await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='RIDER'", [userId]);
    if (!rider.rowCount) return res.status(404).json({ error: 'Rider not found' });
    await ensureRiderProfile(userId);
    const reviewError = await tx(async (client) => {
      const profile = await lockRiderVerificationProfile(client, userId);
      if (!profile) return 'Rider verification profile not found';
      if (body.status === 'APPROVED') {
        if (profile.verificationStatus !== 'PENDING') return 'Only a pending rider verification submission can be approved.';
        const prerequisiteError = riderVerificationPrerequisiteError(profile);
        if (prerequisiteError) return prerequisiteError;
        const evidence = await client.query<{ total: string; rejected: string }>(
          `SELECT COUNT(*)::text AS total, COUNT(*) FILTER (WHERE status='REJECTED')::text AS rejected
           FROM rider_verification_documents WHERE rider_user_id=$1`,
          [userId],
        );
        const evidenceCount = evidence.rows[0];
        if (!evidenceCount || Number(evidenceCount.total) === 0) return 'At least one verification document is required before approval';
        if (Number(evidenceCount.rejected) > 0) return 'Replace all rejected verification documents before approval';
      }
      const updated = await client.query(
        `UPDATE rider_profiles SET verification_status=$2, availability_status=CASE WHEN $2='APPROVED' THEN availability_status ELSE 'OFFLINE' END,
                                   verified_at=CASE WHEN $2='APPROVED' THEN now() ELSE NULL END,
                                   verified_by_user_id=$3, verification_note=$4, updated_at=now()
         WHERE user_id=$1${body.status === 'APPROVED' ? " AND verification_status='PENDING'" : ''}`,
        [userId, body.status, req.userId, body.note || null],
      );
      if (!updated.rowCount && body.status === 'APPROVED') return 'Only a pending rider verification submission can be approved.';
      if (body.status === 'APPROVED' || body.status === 'REJECTED') {
        await client.query(
          `UPDATE rider_verification_documents SET status=$2, reviewed_by_user_id=$3, reviewed_at=now(),
                                                   review_note=COALESCE($4, review_note), updated_at=now()
           WHERE rider_user_id=$1 AND status='PENDING'`,
          [userId, body.status, req.userId, body.note || null],
        );
      }
      return undefined;
    });
    if (reviewError) return res.status(409).json({ error: reviewError });
    return res.json({ profile: await riderProfile(userId) });
  } catch (error) {
    next(error);
  }
});

router.patch('/admin/riders/:userId/documents/:documentId', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const userId = z.string().uuid().parse(req.params.userId);
    const documentId = z.string().uuid().parse(req.params.documentId);
    const body = z.object({ status: z.enum(['APPROVED', 'REJECTED']), note: z.string().trim().max(500).optional() }).parse(req.body);
    const document = await tx(async (client) => {
      const updated = (
        await client.query(
          `UPDATE rider_verification_documents SET status=$3, reviewed_by_user_id=$4, reviewed_at=now(), review_note=$5, updated_at=now()
           WHERE id=$1 AND rider_user_id=$2
           RETURNING id, document_type AS "documentType", status, review_note AS "reviewNote", reviewed_at AS "reviewedAt"`,
          [documentId, userId, body.status, req.userId, body.note || null],
        )
      ).rows[0];
      if (updated && body.status === 'REJECTED') {
        await resetRiderVerification(client, userId, body.note || 'A verification document was rejected. Submit new documents for review.', 'REJECTED');
      }
      return updated;
    });
    if (!document) return res.status(404).json({ error: 'Verification document not found' });
    return res.json({ document });
  } catch (error) {
    next(error);
  }
});

router.delete('/admin/riders/:userId/documents/:documentId', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const userId = z.string().uuid().parse(req.params.userId);
    const documentId = z.string().uuid().parse(req.params.documentId);
    const deleted = await tx(async (client) => {
      const document = (
        await client.query<{ id: string; document_url: string }>(
          'DELETE FROM rider_verification_documents WHERE id=$1 AND rider_user_id=$2 RETURNING id, document_url',
          [documentId, userId],
        )
      ).rows[0];
      if (!document) return undefined;
      await resetRiderVerification(client, userId, 'A verification document was removed by operations. The rider must submit new documents for approval.');
      return document;
    });
    if (!deleted) return res.status(404).json({ error: 'Verification document not found' });
    await deleteStoredFiles([deleted.document_url]);
    return res.json({ profile: await riderProfile(userId), message: 'Document removed. Rider verification must be completed again.' });
  } catch (error) {
    next(error);
  }
});

router.post('/admin/riders/:userId/verification/cancel', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const userId = z.string().uuid().parse(req.params.userId);
    const body = riderVerificationCancellationSchema.parse(req.body || {});
    const rider = await pool.query("SELECT 1 FROM users WHERE id=$1 AND role='RIDER'", [userId]);
    if (!rider.rowCount) return res.status(404).json({ error: 'Rider not found' });
    const removed = await tx(async (client) => {
      const documents = await client.query<{ document_url: string }>(
        'DELETE FROM rider_verification_documents WHERE rider_user_id=$1 RETURNING document_url',
        [userId],
      );
      await resetRiderVerification(
        client,
        userId,
        body.note || 'Operations cancelled this verification submission. The rider must upload new documents to verify again.',
      );
      return documents.rows.map((row) => row.document_url);
    });
    await deleteStoredFiles(removed);
    return res.json({ profile: await riderProfile(userId), message: 'Verification cancelled and uploaded documents cleared.' });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/analytics', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    await expireStalePendingOrders();
    const { range } = z.object({ range: analyticsRangeSchema }).parse(req.query);
    const analytics = await getAdminAnalytics(pool, range);
    return res.json(analytics);
  } catch (error) {
    next(error);
  }
});

router.get('/admin/analytics/export', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    await expireStalePendingOrders();
    const { range } = z.object({ range: analyticsRangeSchema }).parse(req.query);
    const analytics = await getAdminAnalytics(pool, range);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mahbub-platform-analytics-${range}.csv"`);
    return res.send(formatAdminAnalyticsCsv(analytics));
  } catch (error) {
    next(error);
  }
});

router.get('/support-tickets', auth, async (req, res, next) => {
  try {
    const tickets = await pool.query(
      `SELECT t.id, t.order_id AS "orderId", t.status, t.priority, t.subject,
              t.last_customer_message_at AS "lastCustomerMessageAt", t.last_staff_message_at AS "lastStaffMessageAt",
              t.created_at AS "createdAt", t.updated_at AS "updatedAt",
              o.status AS "orderStatus", r.name AS "restaurantName",
              (SELECT COUNT(*)::int FROM support_ticket_messages m WHERE m.ticket_id=t.id AND m.is_internal=false) AS "messageCount"
       FROM support_tickets t
       LEFT JOIN orders o ON o.id=t.order_id
       LEFT JOIN restaurants r ON r.id=o.restaurant_id
       WHERE t.customer_user_id=$1
       ORDER BY t.updated_at DESC LIMIT 100`,
      [req.userId],
    );
    return res.json({ tickets: tickets.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/support-tickets', auth, async (req, res, next) => {
  try {
    const body = createSupportTicketSchema.parse(req.body);
    const ticket = await tx(async (client) => {
      if (body.orderId) {
        const order = await client.query('SELECT 1 FROM orders WHERE id=$1 AND user_id=$2', [body.orderId, req.userId]);
        if (!order.rowCount) throw new OrderValidationError('Choose one of your own orders for this support request.');
      }
      const created = (
        await client.query(
          `INSERT INTO support_tickets(customer_user_id, order_id, subject)
           VALUES($1,$2,$3)
           RETURNING id, order_id AS "orderId", status, priority, subject, created_at AS "createdAt", updated_at AS "updatedAt"`,
          [req.userId, body.orderId || null, body.subject],
        )
      ).rows[0];
      await client.query(
        `INSERT INTO support_ticket_messages(ticket_id, author_user_id, body)
         VALUES($1,$2,$3)`,
        [created.id, req.userId, body.message],
      );
      return created;
    });
    return res.status(201).json({ ticket });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.get('/support-tickets/:id', auth, async (req, res, next) => {
  try {
    const ticketId = z.string().uuid().parse(req.params.id);
    const ticket = (
      await pool.query(
        `SELECT t.id, t.order_id AS "orderId", t.status, t.priority, t.subject,
                t.last_customer_message_at AS "lastCustomerMessageAt", t.last_staff_message_at AS "lastStaffMessageAt",
                t.created_at AS "createdAt", t.updated_at AS "updatedAt", o.status AS "orderStatus", r.name AS "restaurantName"
         FROM support_tickets t
         LEFT JOIN orders o ON o.id=t.order_id
         LEFT JOIN restaurants r ON r.id=o.restaurant_id
         WHERE t.id=$1 AND t.customer_user_id=$2`,
        [ticketId, req.userId],
      )
    ).rows[0];
    if (!ticket) return res.status(404).json({ error: 'Support request not found' });
    const messages = await pool.query(
      `SELECT m.id, CASE WHEN m.author_user_id=t.customer_user_id THEN m.author_user_id ELSE NULL END AS "authorUserId",
              m.body, m.created_at AS "createdAt",
              CASE WHEN m.author_user_id=t.customer_user_id THEN 'CUSTOMER' ELSE 'SUPPORT' END AS "authorType"
       FROM support_ticket_messages m JOIN support_tickets t ON t.id=m.ticket_id
       WHERE m.ticket_id=$1 AND m.is_internal=false ORDER BY m.created_at ASC`,
      [ticketId],
    );
    return res.json({ ticket, messages: messages.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/support-tickets/:id/messages', auth, async (req, res, next) => {
  try {
    const ticketId = z.string().uuid().parse(req.params.id);
    const body = supportTicketMessageSchema.parse(req.body);
    const message = await tx(async (client) => {
      const ticket = (
        await client.query<{ status: string }>('SELECT status FROM support_tickets WHERE id=$1 AND customer_user_id=$2 FOR UPDATE', [ticketId, req.userId])
      ).rows[0];
      if (!ticket) return undefined;
      await client.query(
        `UPDATE support_tickets
         SET status=CASE WHEN status IN ('RESOLVED','CLOSED') THEN 'OPEN' ELSE status END,
             last_customer_message_at=now(), updated_at=now(), resolved_at=NULL, resolved_by_user_id=NULL
         WHERE id=$1`,
        [ticketId],
      );
      return (
        await client.query(
          `INSERT INTO support_ticket_messages(ticket_id, author_user_id, body)
           VALUES($1,$2,$3)
           RETURNING id, author_user_id AS "authorUserId", body, created_at AS "createdAt"`,
          [ticketId, req.userId, body.message],
        )
      ).rows[0];
    });
    if (!message) return res.status(404).json({ error: 'Support request not found' });
    return res.status(201).json({ message: { ...message, authorType: 'CUSTOMER' } });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/support-tickets', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const query = supportTicketQueueQuerySchema.parse(req.query);
    const tickets = await pool.query(
      `SELECT t.id, t.order_id AS "orderId", t.status, t.priority, t.subject,
              t.assigned_authority_user_id AS "assignedAuthorityUserId", t.last_customer_message_at AS "lastCustomerMessageAt",
              t.last_staff_message_at AS "lastStaffMessageAt", t.created_at AS "createdAt", t.updated_at AS "updatedAt",
              customer.full_name AS "customerName", customer.email AS "customerEmail", o.status AS "orderStatus", r.name AS "restaurantName",
              assignee.full_name AS "assigneeName",
              (SELECT COUNT(*)::int FROM support_ticket_messages m WHERE m.ticket_id=t.id) AS "messageCount"
       FROM support_tickets t
       JOIN users customer ON customer.id=t.customer_user_id
       LEFT JOIN users assignee ON assignee.id=t.assigned_authority_user_id
       LEFT JOIN orders o ON o.id=t.order_id
       LEFT JOIN restaurants r ON r.id=o.restaurant_id
       WHERE ($1::text IS NULL OR t.status=$1)
       ORDER BY CASE t.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END, t.updated_at ASC
       LIMIT $2`,
      [query.status || null, query.limit],
    );
    return res.json({ tickets: tickets.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/support-tickets/:id', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const ticketId = z.string().uuid().parse(req.params.id);
    const ticket = (
      await pool.query(
        `SELECT t.id, t.customer_user_id AS "customerUserId", t.order_id AS "orderId", t.status, t.priority, t.subject,
                t.assigned_authority_user_id AS "assignedAuthorityUserId", t.created_at AS "createdAt", t.updated_at AS "updatedAt",
                customer.full_name AS "customerName", customer.email AS "customerEmail", o.status AS "orderStatus", r.name AS "restaurantName"
         FROM support_tickets t
         JOIN users customer ON customer.id=t.customer_user_id
         LEFT JOIN orders o ON o.id=t.order_id
         LEFT JOIN restaurants r ON r.id=o.restaurant_id
         WHERE t.id=$1`,
        [ticketId],
      )
    ).rows[0];
    if (!ticket) return res.status(404).json({ error: 'Support request not found' });
    const messages = await pool.query(
      `SELECT m.id, m.author_user_id AS "authorUserId", m.body, m.is_internal AS "isInternal", m.created_at AS "createdAt",
              CASE WHEN m.author_user_id=t.customer_user_id THEN 'CUSTOMER' ELSE 'SUPPORT' END AS "authorType"
       FROM support_ticket_messages m JOIN support_tickets t ON t.id=m.ticket_id
       WHERE m.ticket_id=$1 ORDER BY m.created_at ASC`,
      [ticketId],
    );
    return res.json({ ticket, messages: messages.rows });
  } catch (error) {
    next(error);
  }
});

router.patch('/admin/support-tickets/:id', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const ticketId = z.string().uuid().parse(req.params.id);
    const body = supportTicketUpdateSchema.parse(req.body);
    if (body.assignedAuthorityUserId && !(await isAdmin(body.assignedAuthorityUserId))) return res.status(400).json({ error: 'The assignee must be an authority administrator' });
    const ticket = (
      await pool.query(
        `UPDATE support_tickets SET
           status=COALESCE($2, status), priority=COALESCE($3, priority),
           assigned_authority_user_id=CASE WHEN $4::boolean THEN $5::uuid ELSE assigned_authority_user_id END,
           resolved_at=CASE WHEN $2::text IS NULL THEN resolved_at WHEN $2 IN ('RESOLVED','CLOSED') THEN now() ELSE NULL END,
           resolved_by_user_id=CASE WHEN $2::text IS NULL THEN resolved_by_user_id WHEN $2 IN ('RESOLVED','CLOSED') THEN $6 ELSE NULL END,
           updated_at=now()
         WHERE id=$1
         RETURNING id, status, priority, assigned_authority_user_id AS "assignedAuthorityUserId", resolved_at AS "resolvedAt", updated_at AS "updatedAt"`,
        [ticketId, body.status || null, body.priority || null, body.assignedAuthorityUserId !== undefined, body.assignedAuthorityUserId || null, req.userId],
      )
    ).rows[0];
    if (!ticket) return res.status(404).json({ error: 'Support request not found' });
    return res.json({ ticket });
  } catch (error) {
    next(error);
  }
});

router.post('/admin/support-tickets/:id/messages', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const ticketId = z.string().uuid().parse(req.params.id);
    const body = z.object({ message: z.string().trim().min(1).max(4_000), internal: z.boolean().default(false) }).parse(req.body);
    const message = await tx(async (client) => {
      const ticket = (await client.query('SELECT 1 FROM support_tickets WHERE id=$1 FOR UPDATE', [ticketId])).rows[0];
      if (!ticket) return undefined;
      // Internal notes stay invisible to the customer: they must not move the case to
      // IN_PROGRESS or change the "last staff reply" time the customer can see.
      await client.query(
        body.internal
          ? `UPDATE support_tickets SET assigned_authority_user_id=COALESCE(assigned_authority_user_id, $2) WHERE id=$1`
          : `UPDATE support_tickets SET status=CASE WHEN status='OPEN' THEN 'IN_PROGRESS' ELSE status END,
               assigned_authority_user_id=COALESCE(assigned_authority_user_id, $2),
               last_staff_message_at=now(), updated_at=now() WHERE id=$1`,
        [ticketId, req.userId],
      );
      return (
        await client.query(
          `INSERT INTO support_ticket_messages(ticket_id, author_user_id, body, is_internal)
           VALUES($1,$2,$3,$4)
           RETURNING id, author_user_id AS "authorUserId", body, is_internal AS "isInternal", created_at AS "createdAt"`,
          [ticketId, req.userId, body.message, body.internal],
        )
      ).rows[0];
    });
    if (!message) return res.status(404).json({ error: 'Support request not found' });
    return res.status(201).json({ message });
  } catch (error) {
    next(error);
  }
});

router.get('/reviews', auth, async (req, res, next) => {
  try {
    const reviews = await pool.query(
      `SELECT v.id, v.target_type AS "target", v.rating, v.comment, v.created_at AS "createdAt",
              v.restaurant_id AS "restaurantId", r.name AS "restaurantName",
              v.rider_user_id AS "riderUserId", rider.full_name AS "riderName",
              CASE WHEN v.target_type='RESTAURANT' THEN r.name ELSE rider.full_name END AS "targetName",
              v.order_id AS "orderId"
       FROM reviews v
       LEFT JOIN restaurants r ON r.id = v.restaurant_id
       LEFT JOIN users rider ON rider.id = v.rider_user_id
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
    const body = customerReviewSchema.parse(req.body);
    const eligible = await pool.query<{ restaurant_id: string | null; rider_user_id: string | null }>(
      "SELECT restaurant_id, rider_user_id FROM orders WHERE id=$1 AND user_id=$2 AND status='DELIVERED'",
      [body.orderId, req.userId],
    );
    if (!eligible.rowCount) return res.status(403).json({ error: 'Only delivered orders can be reviewed' });

    const order = eligible.rows[0];
    const recipientId = body.target === 'RESTAURANT' ? order.restaurant_id : order.rider_user_id;
    if (!recipientId) {
      return res.status(400).json({
        error: body.target === 'RESTAURANT'
          ? 'This order has no restaurant to review'
          : 'This order has no rider to review',
      });
    }

    // The recipient column is selected from a fixed pair rather than accepting a
    // client-provided ID, so customers can only review the restaurant or rider on
    // their own delivered order.
    const recipientColumn = body.target === 'RESTAURANT' ? 'restaurant_id' : 'rider_user_id';
    const review = (
      await pool.query(
        `INSERT INTO reviews(user_id, ${recipientColumn}, order_id, target_type, rating, comment)
         VALUES($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING id, target_type AS "target", restaurant_id AS "restaurantId", rider_user_id AS "riderUserId",
                   order_id AS "orderId", rating, comment, created_at AS "createdAt"`,
        [req.userId, recipientId, body.orderId, body.target, body.rating, body.comment || null],
      )
    ).rows[0];
    if (!review) return res.status(409).json({ error: `You have already reviewed this ${body.target === 'RESTAURANT' ? 'restaurant' : 'rider'} for this order` });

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
      const ledger = await client.query(
        'SELECT points, reason, order_id AS "orderId", created_at AS "createdAt" FROM loyalty_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',
        [req.userId],
      );
      const rewards = await client.query<LoyaltyRewardCoupon>(
        `SELECT code, threshold_points AS "thresholdPoints", value_cents AS "valueCents", issued_at AS "issuedAt"
         FROM loyalty_reward_coupons
         WHERE user_id=$1 AND redeemed_at IS NULL
         ORDER BY threshold_points, issued_at`,
        [req.userId],
      );
      return { points: user.points, ledger: ledger.rows, rewards: rewards.rows };
    });
    return res.json(loyalty);
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(404).json({ error: error.message });
    next(error);
  }
});
