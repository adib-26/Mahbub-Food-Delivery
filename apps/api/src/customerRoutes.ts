import {
  EmailNotVerifiedError,
  addOrderStatusEvent,
  cancellationRequestJsonSql,
  cancellationRequestUserLimit,
  closeOpenCheckoutsForCustomer,
  closeUnpaidCheckout,
  couponLimitError,
  createOrderCheckoutSession,
  customerCancellationError,
  customerCancellationRequestSchema,
  customerOrderCancellationSchema,
  queueOrderNotification,
  GeocodeLookupError,
  OrderValidationError,
  StripeCheckoutMismatchError,
  StripeConfigError,
  applyPaidCheckoutSession,
  assertEmailVerified,
  auth,
  cancelUnpaidStripeOrder,
  checkoutSchema,
  completeStripePaymentOutcome,
  decodeCursor,
  dispatchNotification,
  distanceKm,
  effectiveBasePrice,
  ensureDeliveryAddressCoordinates,
  ensureLoyaltyRewardCoupons,
  ensureRestaurantCoordinates,
  expireCheckoutSession,
  expireStalePendingOrdersIfDue,
  geocodeAddress,
  geocodeUserLimit,
  getStripe,
  isRefundableCardPayment,
  isRestaurantWithinBusinessHours,
  isStripeConfigured,
  isWithinDeliveryRadius,
  loadCashOrderStanding,
  pageAfter,
  pageLimitSchema,
  pool,
  refundStripeOrder,
  restoreLoyaltyRewardForOrder,
  reverseGeocode,
  router,
  sendGeocodeError,
  tx,
  validCoordinates,
  withMenuItemImageUrl,
  withCustomerCancellation,
  withRestaurantImageUrls,
  z,
  type Coordinates,
} from './routeContext';

router.get('/geocode', auth, geocodeUserLimit, async (req, res, next) => {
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

router.get('/geocode/reverse', auth, geocodeUserLimit, async (req, res, next) => {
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
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'Invalid address id' });
    await pool.query('DELETE FROM addresses WHERE id=$1 AND user_id=$2', [id.data, req.userId]);
    return res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.patch('/addresses/:id/default', auth, async (req, res, next) => {
  try {
    const id = z.uuid().safeParse(req.params.id);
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
    const query = z.object({
      limit: pageLimitSchema,
      cursor: z.string().trim().max(300).optional(),
      q: z.string().trim().max(80).optional(),
    }).parse(req.query);
    const cursor = decodeCursor(query.cursor);
    if (query.cursor && !cursor) return res.status(400).json({ error: 'Invalid page cursor.' });
    // Matches the restaurant name, city, or any cuisine tag. LIKE wildcards in the search
    // text are escaped so they match literally.
    const search = query.q ? `%${query.q.replace(/[\\%_]/g, (character) => `\\${character}`)}%` : null;
    const restaurants = await pool.query(
      `SELECT r.id, r.name, r.description, r.cuisine, r.cuisine_categories AS "cuisineCategories", r.business_hours AS "businessHours", r.city,
              r.logo_url AS "logoUrl", r.banner_url AS "bannerUrl",
              r.status, r.delivery_radius_km::float AS "deliveryRadiusKm", r.minimum_order_cents AS "minimumOrderCents",
              (f.user_id IS NOT NULL) AS "isFavorite"
       FROM restaurants r
       LEFT JOIN favorites f ON f.restaurant_id = r.id AND f.user_id = $1
       WHERE r.listing_status = 'APPROVED'
         AND ($2::text IS NULL OR (r.name, r.id) > ($2::text, $3::uuid))
         AND ($5::text IS NULL OR r.name ILIKE $5 OR r.city ILIKE $5 OR r.cuisine ILIKE $5
              OR EXISTS (SELECT 1 FROM unnest(r.cuisine_categories) AS tag WHERE tag ILIKE $5))
       ORDER BY r.name, r.id
       LIMIT $4`,
      [req.userId, cursor?.name ?? null, cursor?.id ?? null, query.limit + 1, search],
    );
    const paged = pageAfter(restaurants.rows, query.limit, (row) => ({ name: String(row.name), id: String(row.id) }));
    return res.json({
      restaurants: paged.page.map((row) => ({ ...withRestaurantImageUrls(row), isOpenNow: isRestaurantWithinBusinessHours(row.businessHours) })),
      nextCursor: paged.nextCursor,
    });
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
         FROM restaurants WHERE id=$1 AND listing_status = 'APPROVED'`,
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
      restaurant: { ...withRestaurantImageUrls(restaurant), reviewSummary: reviewSummaryResult.rows[0], isOpenNow: isRestaurantWithinBusinessHours(restaurant.businessHours) },
      categories: categoryResult.rows.map((category) => ({ ...category, items: items.filter((item) => item.categoryId === category.id) })),
      reviews: reviewResult.rows,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/coupons', auth, async (req, res, next) => {
  try {
    const restaurantId = z.uuid().optional().safeParse(req.query.restaurantId);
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
       WHERE f.user_id=$1 AND r.listing_status = 'APPROVED' ORDER BY f.created_at DESC`,
      [req.userId],
    );
    return res.json({ favorites: favorites.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/favorites/:restaurantId', auth, async (req, res, next) => {
  try {
    const restaurantId = z.uuid().safeParse(req.params.restaurantId);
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
    const restaurantId = z.uuid().safeParse(req.params.restaurantId);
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

// What checkout can offer this customer right now: card payment, and whether cash on delivery
// is available under the cash-order limits (with the reason when it is not).
router.get('/checkout/options', auth, async (req, res, next) => {
  try {
    return res.json({ stripeEnabled: isStripeConfigured(), cashOnDelivery: await loadCashOrderStanding(req.userId!) });
  } catch (error) {
    next(error);
  }
});

router.get('/orders', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrdersIfDue();
    const orders = await pool.query(
      `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
              o.payment_status AS "paymentStatus", o.paid_at AS "paidAt", o.stripe_dispute_status AS "disputeStatus",
              o.restaurant_id AS "restaurantId", r.name AS "restaurantName", o.rider_user_id AS "riderUserId", rider.full_name AS "riderName",
              (SELECT string_agg(oi.quantity || '× ' || oi.item_name, ', ' ORDER BY oi.created_at) FROM order_items oi WHERE oi.order_id=o.id) AS "itemSummary",
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "restaurantReviewed",
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER') AS "riderReviewed",
              -- Keep the original field for older clients; it represents the restaurant review.
              EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "reviewed",
              (o.status='DELIVERED' AND o.restaurant_id IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT'
              )) AS "canReviewRestaurant",
              (o.status='DELIVERED' AND o.rider_user_id IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER'
              )) AS "canReviewRider",
              ${cancellationRequestJsonSql} AS "cancellationRequest"
       FROM orders o
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN users rider ON rider.id = o.rider_user_id
       WHERE o.user_id=$1 ORDER BY o.created_at DESC`,
      [req.userId],
    );
    return res.json({ orders: orders.rows.map(withCustomerCancellation) });
  } catch (error) {
    next(error);
  }
});

router.get('/orders/:id', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrdersIfDue();
    const orderId = z.uuid().safeParse(req.params.id);
    if (!orderId.success) return res.status(400).json({ error: 'Invalid order id' });
    const order = (
      await pool.query(
        `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
                o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
                o.payment_status AS "paymentStatus", o.paid_at AS "paidAt", o.stripe_dispute_status AS "disputeStatus",
                o.restaurant_id AS "restaurantId", r.name AS "restaurantName", r.address AS "restaurantAddress", r.phone AS "restaurantPhone",
                o.rider_user_id AS "riderUserId", rider.full_name AS "riderName",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "restaurantReviewed",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER') AS "riderReviewed",
                EXISTS(SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT') AS "reviewed",
                (o.status='DELIVERED' AND o.restaurant_id IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RESTAURANT'
                )) AS "canReviewRestaurant",
                (o.status='DELIVERED' AND o.rider_user_id IS NOT NULL AND NOT EXISTS(
                  SELECT 1 FROM reviews v WHERE v.order_id=o.id AND v.user_id=o.user_id AND v.target_type='RIDER'
                )) AS "canReviewRider",
                ${cancellationRequestJsonSql} AS "cancellationRequest"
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
        // Staff names stay private: the customer sees who acted (themselves, the kitchen, the
        // rider) rather than a restaurant owner's personal name.
        `SELECT e.status, e.kind, e.note, e.created_at AS "createdAt",
                CASE
                  WHEN e.actor_user_id IS NULL THEN 'SYSTEM'
                  WHEN e.actor_user_id = o.user_id THEN 'CUSTOMER'
                  WHEN actor.role = 'RIDER' THEN 'RIDER'
                  ELSE 'RESTAURANT'
                END AS "actorRole"
         FROM order_status_events e
         JOIN orders o ON o.id=e.order_id
         LEFT JOIN users actor ON actor.id=e.actor_user_id
         WHERE e.order_id=$1 ORDER BY e.created_at`,
        [order.id],
      ),
    ]);
    return res.json({ order: withCustomerCancellation(order), items: items.rows, events: events.rows });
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
    const owned = await pool.query<{ id: string; stripe_checkout_session_id: string | null }>(
      'SELECT id, stripe_checkout_session_id FROM orders WHERE id=$1 AND user_id=$2',
      [orderId, req.userId],
    );
    if (!owned.rowCount) return res.status(404).json({ error: 'Order not found' });
    if (owned.rows[0].stripe_checkout_session_id !== sessionId) {
      throw new StripeCheckoutMismatchError('Stripe checkout session does not match this order.');
    }
    if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
    } else if (session.status === 'expired') {
      const notificationId = await cancelUnpaidStripeOrder(orderId, 'Stripe checkout expired before payment was completed.', sessionId);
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
    if (error instanceof OrderValidationError || error instanceof StripeCheckoutMismatchError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.post('/orders/:id/cancel-unpaid', auth, async (req, res, next) => {
  try {
    const orderId = z.uuid().parse(req.params.id);
    const owned = (
      await pool.query<{ id: string; stripe_checkout_session_id: string | null }>(
        `SELECT id, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND user_id=$2 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'`,
        [orderId, req.userId],
      )
    ).rows[0];
    if (!owned) return res.status(404).json({ error: 'Unpaid Stripe order not found' });
    // The hosted checkout page is closed first. Otherwise the customer could go back to the
    // Stripe tab and pay for an order that has already been cancelled.
    if ((await closeUnpaidCheckout(owned, 'Stripe checkout was cancelled.')) === 'paid') {
      return res.status(409).json({ error: 'This order was already paid, so it was not cancelled.' });
    }
    return res.status(204).end();
  } catch (error) {
    if (error instanceof OrderValidationError || error instanceof StripeCheckoutMismatchError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

// Sends the customer back to the Stripe page of an unpaid order, for example after they left
// it with the browser's Back button. A checkout that was paid or expired meanwhile is settled.
router.post('/orders/:id/checkout', auth, async (req, res, next) => {
  try {
    const orderId = z.uuid().parse(req.params.id);
    const owned = (
      await pool.query<{ id: string; stripe_checkout_session_id: string | null }>(
        `SELECT id, stripe_checkout_session_id FROM orders
         WHERE id=$1 AND user_id=$2 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'`,
        [orderId, req.userId],
      )
    ).rows[0];
    if (!owned) return res.status(409).json({ error: 'This order is no longer waiting for a card payment.' });
    // The Stripe page is created just after the order; a click in between must not cancel it.
    if (!owned.stripe_checkout_session_id) return res.status(409).json({ error: 'Your card checkout is still being prepared. Try again in a moment.' });
    const stripe = getStripe();
    if (!stripe) throw new StripeConfigError();
    const session = await stripe.checkout.sessions.retrieve(owned.stripe_checkout_session_id);
    if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
      completeStripePaymentOutcome(await applyPaidCheckoutSession(session));
      return res.json({ paid: true });
    }
    if (session.status === 'open' && session.url) return res.json({ checkoutUrl: session.url });
    const notificationId = await cancelUnpaidStripeOrder(owned.id, 'Stripe checkout expired before payment was completed.', owned.stripe_checkout_session_id);
    if (notificationId) void dispatchNotification(notificationId);
    return res.status(409).json({ error: 'This card checkout expired, so the order was cancelled. You were not charged.' });
  } catch (error) {
    if (error instanceof StripeConfigError) return res.status(503).json({ error: error.message });
    if (error instanceof OrderValidationError || error instanceof StripeCheckoutMismatchError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

type CustomerOrderRow = {
  id: string;
  status: string;
  payment_method: string;
  payment_status: string;
  total_cents: number;
  rider_user_id: string | null;
  cancellation_request_status: string | null;
  stripe_checkout_session_id: string | null;
};

const customerOrderRowColumns = `id, status, payment_method, payment_status, total_cents, rider_user_id,
  cancellation_request_status, stripe_checkout_session_id`;

function policyOrder(row: CustomerOrderRow) {
  return {
    status: row.status,
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    totalCents: row.total_cents,
    riderUserId: row.rider_user_id,
    cancellationRequestStatus: row.cancellation_request_status,
  };
}

// Free cancellation until the restaurant accepts (see cancellationPolicy.ts). A card payment
// is refunded in full, an unpaid checkout is closed, and a redeemed coupon or loyalty reward
// is returned. After acceptance the customer asks the restaurant instead.
router.post('/orders/:id/cancel', auth, async (req, res, next) => {
  try {
    const orderId = z.uuid().parse(req.params.id);
    const { reason } = customerOrderCancellationSchema.parse(req.body ?? {});
    const note = reason ? `Cancelled by the customer: ${reason}` : 'Cancelled by the customer before the restaurant accepted it.';
    const unpaid = (
      await pool.query<CustomerOrderRow>(
        `SELECT ${customerOrderRowColumns} FROM orders
         WHERE id=$1 AND user_id=$2 AND payment_method='STRIPE' AND payment_status='UNPAID' AND status='PENDING'`,
        [orderId, req.userId],
      )
    ).rows[0];
    if (unpaid) {
      const outcome = await closeUnpaidCheckout(unpaid, reason ? `You cancelled the card checkout: ${reason}` : 'You cancelled the card checkout.');
      if (outcome === 'paid') {
        return res.status(409).json({ error: 'Your card payment had already gone through, so the order was kept. It is with the restaurant now.' });
      }
      if (outcome === 'unchanged') return res.status(409).json({ error: 'This order changed while it was being cancelled. Refresh to see its latest status.' });
      return res.json({ order: { id: unpaid.id, status: 'CANCELLED', paymentStatus: 'UNPAID' } });
    }
    const cancelled = await tx(async (client) => {
      const current = (
        await client.query<CustomerOrderRow>(
          `SELECT ${customerOrderRowColumns} FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE`,
          [orderId, req.userId],
        )
      ).rows[0];
      if (!current) return undefined;
      const policyError = current.payment_status === 'UNPAID'
        ? 'This order is still waiting for card payment. Try again in a moment.'
        : customerCancellationError(policyOrder(current), 'CANCEL');
      if (policyError) throw new OrderValidationError(policyError);
      const refundsPayment = isRefundableCardPayment(current);
      // customer_cancelled_at counts toward the cash-on-delivery limits for cash orders.
      const updated = (
        await client.query(
          `UPDATE orders SET status='CANCELLED', payment_status=CASE WHEN $2 THEN 'REFUND_PENDING' ELSE payment_status END,
                  customer_cancelled_at=now(), updated_at=now()
           WHERE id=$1
           RETURNING id, status, payment_status AS "paymentStatus", updated_at AS "updatedAt"`,
          [current.id, refundsPayment],
        )
      ).rows[0];
      await restoreLoyaltyRewardForOrder(client, current.id);
      await addOrderStatusEvent(client, current.id, 'CANCELLED', req.userId!, note);
      const notificationId = await queueOrderNotification(client, current.id, 'ORDER_CANCELLED', req.userId, 'You cancelled it before the restaurant accepted it.');
      return { order: updated, notificationId, refundsPayment };
    });
    if (!cancelled) return res.status(404).json({ error: 'Order not found' });
    if (cancelled.notificationId) void dispatchNotification(cancelled.notificationId);
    if (cancelled.refundsPayment) void refundStripeOrder(cancelled.order.id);
    return res.json({ order: cancelled.order });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    if (error instanceof StripeCheckoutMismatchError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

// After the restaurant accepts, the customer asks it to cancel. The kitchen sees the request
// on the order and approves (cancel and refund) or declines with a reason.
router.post('/orders/:id/cancellation-request', auth, cancellationRequestUserLimit, async (req, res, next) => {
  try {
    const orderId = z.uuid().parse(req.params.id);
    const { reason } = customerCancellationRequestSchema.parse(req.body ?? {});
    const requested = await tx(async (client) => {
      const current = (
        await client.query<CustomerOrderRow>(
          `SELECT ${customerOrderRowColumns} FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE`,
          [orderId, req.userId],
        )
      ).rows[0];
      if (!current) return undefined;
      const policyError = customerCancellationError(policyOrder(current), 'REQUEST');
      if (policyError) throw new OrderValidationError(policyError);
      await client.query(
        `UPDATE orders
         SET cancellation_request_status='PENDING', cancellation_request_reason=$2, cancellation_requested_at=now(),
             cancellation_responded_at=NULL, cancellation_response_note=NULL, updated_at=now()
         WHERE id=$1`,
        [current.id, reason],
      );
      await addOrderStatusEvent(client, current.id, current.status, req.userId!, reason, 'CANCELLATION_REQUESTED');
      return current.id;
    });
    if (!requested) return res.status(404).json({ error: 'Order not found' });
    return res.status(201).json({ cancellationRequest: { status: 'PENDING', reason } });
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.delete('/orders/:id/cancellation-request', auth, async (req, res, next) => {
  try {
    const orderId = z.uuid().parse(req.params.id);
    const withdrawn = await tx(async (client) => {
      const current = (
        await client.query<CustomerOrderRow>(
          `SELECT ${customerOrderRowColumns} FROM orders WHERE id=$1 AND user_id=$2 FOR UPDATE`,
          [orderId, req.userId],
        )
      ).rows[0];
      if (!current) return undefined;
      const policyError = customerCancellationError(policyOrder(current), 'WITHDRAW_REQUEST');
      if (policyError) throw new OrderValidationError(policyError);
      await client.query(
        `UPDATE orders SET cancellation_request_status='WITHDRAWN', cancellation_responded_at=now(), updated_at=now() WHERE id=$1`,
        [current.id],
      );
      await addOrderStatusEvent(client, current.id, current.status, req.userId!, 'The customer withdrew the cancellation request.', 'CANCELLATION_WITHDRAWN');
      return current.id;
    });
    if (!withdrawn) return res.status(404).json({ error: 'Order not found' });
    return res.status(204).end();
  } catch (error) {
    if (error instanceof OrderValidationError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

router.post('/orders', auth, async (req, res, next) => {
  try {
    const body = checkoutSchema.parse(req.body);
    await assertEmailVerified(req.userId!);
    if (body.paymentMethod === 'STRIPE' && !isStripeConfigured()) {
      return res.status(503).json({ error: 'Stripe checkout is not configured on the server.' });
    }
    // A checkout the customer left with the Back button would otherwise stay payable, and keep
    // the coupon or loyalty reward this order may want to use.
    await closeOpenCheckoutsForCustomer(req.userId!).catch((error) => {
      console.error(JSON.stringify({ level: 'error', event: 'close_open_checkouts_failed', userId: req.userId, error: error instanceof Error ? error.message : 'Unknown error' }));
    });
    await ensureDeliveryAddressCoordinates(body.addressId, req.userId!);
    const requestedRestaurant = await ensureRestaurantCoordinates(body.items[0].menuItemId);
    const order = await tx(async (client) => {
      const calculatedLines: Array<{ menuItemId: string; itemName: string; unitPriceCents: number; quantity: number; selections: unknown[]; lineTotalCents: number }> = [];
      let restaurantId: string | undefined;
      let restaurantName = 'Mahbub restaurant';
      let minimumOrderCents = 0;
      let restaurantCoordinates: Coordinates | undefined;
      let deliveryRadiusKm = 0;
      const customer = (
        await client.query<{ email: string }>(
          // Locking the account row makes a customer's cash orders take turns, so two placed at
          // the same moment cannot both slip under the cash-on-delivery limits.
          `SELECT email FROM users WHERE id=$1${body.paymentMethod === 'CASH' ? ' FOR UPDATE' : ''}`,
          [req.userId],
        )
      ).rows[0];
      if (body.paymentMethod === 'CASH') {
        const cash = await loadCashOrderStanding(req.userId!, client);
        if (!cash.available) throw new OrderValidationError(cash.reason || 'Cash on delivery is not available right now. Pay by card instead.');
      }
      const address = (
        await client.query(
          `SELECT label, recipient_name AS "recipientName", phone, line1, line2, city, state, postal_code AS "postalCode", country,
                  latitude, longitude
           FROM addresses WHERE id=$1 AND user_id=$2 FOR SHARE`,
          [body.addressId, req.userId],
        )
      ).rows[0];
      if (!address) throw new OrderValidationError('Choose one of your saved delivery addresses before checkout');
      // Use the locked row only. A pin resolved before this lock can belong to an address that has since changed.
      const addressCoordinates = validCoordinates(address.latitude, address.longitude);
      if (!addressCoordinates) throw new OrderValidationError('The delivery address changed during checkout. Please try again.');
      address.latitude = addressCoordinates.latitude;
      address.longitude = addressCoordinates.longitude;

      for (const line of body.items) {
        const menuItem = (
          await client.query(
            `SELECT i.id, i.name, i.base_price_cents, i.is_available, c.is_available AS category_available,
                    r.id AS restaurant_id, r.name AS restaurant_name, r.status AS restaurant_status, r.business_hours,
                    r.latitude AS restaurant_latitude, r.longitude AS restaurant_longitude,
                    r.delivery_radius_km::float AS delivery_radius_km, r.minimum_order_cents,
                    r.listing_status AS restaurant_listing_status,
                    d.discount_type, d.value, d.starts_at, d.ends_at, d.is_active
             FROM menu_items i
             JOIN menu_categories c ON c.id=i.category_id
             JOIN restaurants r ON r.id=i.restaurant_id
             LEFT JOIN menu_item_discounts d ON d.menu_item_id=i.id
             WHERE i.id=$1 FOR SHARE OF i, r`,
            [line.menuItemId],
          )
        ).rows[0];
        if (!menuItem || !menuItem.is_available || !menuItem.category_available) throw new OrderValidationError('One of the selected menu items is no longer available');
        if (menuItem.restaurant_listing_status !== 'APPROVED') throw new OrderValidationError('This restaurant is not available for orders yet.');
        if (!['OPEN', 'BUSY'].includes(menuItem.restaurant_status)) throw new OrderValidationError('This restaurant is not accepting orders right now');
        if (!isRestaurantWithinBusinessHours(menuItem.business_hours)) throw new OrderValidationError('This restaurant is outside its business hours right now');
        if (restaurantId && restaurantId !== menuItem.restaurant_id) throw new OrderValidationError('An order can only contain items from one restaurant');
        if (menuItem.restaurant_id !== requestedRestaurant.restaurantId) throw new OrderValidationError('The selected restaurant changed during checkout. Please try again.');
        const currentRestaurantCoordinates = validCoordinates(menuItem.restaurant_latitude, menuItem.restaurant_longitude);
        if (!currentRestaurantCoordinates) throw new OrderValidationError('This restaurant delivery location is unavailable. Please try again later.');
        restaurantCoordinates = currentRestaurantCoordinates;
        deliveryRadiusKm = Number(menuItem.delivery_radius_km);
        if (!Number.isFinite(deliveryRadiusKm) || deliveryRadiusKm <= 0) throw new OrderValidationError('This restaurant delivery radius is not configured.');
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
      if (!restaurantCoordinates) throw new OrderValidationError('This restaurant delivery location is unavailable. Please try again later.');
      const deliveryDistanceKm = distanceKm(addressCoordinates, restaurantCoordinates);
      if (!isWithinDeliveryRadius(deliveryDistanceKm, deliveryRadiusKm)) {
        const radiusLabel = (Math.round(deliveryRadiusKm * 100) / 100).toString();
        throw new OrderValidationError(`This address is outside the restaurant's ${radiusLabel} km delivery radius.`);
      }
      let discountCents = 0;
      let couponCode: string | null = null;
      let loyaltyRewardId: string | null = null;
      if (body.couponCode) {
        const coupon = (
          await client.query(
            `SELECT code, restaurant_id, discount_type, value, min_order_cents, starts_at, ends_at, is_active,
                    per_customer_limit, max_redemptions
             FROM coupons WHERE code=$1 FOR UPDATE`,
            [body.couponCode],
          )
        ).rows[0];
        if (coupon) {
          if (!coupon.is_active || coupon.starts_at > new Date() || (coupon.ends_at && coupon.ends_at <= new Date())) {
            throw new OrderValidationError('This coupon is not active');
          }
          if (coupon.restaurant_id && coupon.restaurant_id !== restaurantId) throw new OrderValidationError('This coupon cannot be used at this restaurant');
          if (subtotalCents < Number(coupon.min_order_cents)) throw new OrderValidationError(`This coupon requires an order of at least RM ${(Number(coupon.min_order_cents) / 100).toFixed(2)}`);
          const redemptionCounts = (await client.query<{ customer_count: number; total_count: number }>(
            `SELECT COUNT(*) FILTER (WHERE user_id=$2)::int AS customer_count, COUNT(*)::int AS total_count
             FROM coupon_redemptions WHERE coupon_code=$1`,
            [coupon.code, req.userId],
          )).rows[0];
          const limitError = couponLimitError({
            perCustomerLimit: Number(coupon.per_customer_limit),
            maxRedemptions: coupon.max_redemptions === null ? null : Number(coupon.max_redemptions),
            customerRedemptions: Number(redemptionCounts?.customer_count ?? 0),
            totalRedemptions: Number(redemptionCounts?.total_count ?? 0),
          });
          if (limitError) throw new OrderValidationError(limitError);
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
      if (couponCode && !loyaltyRewardId) {
        await client.query(
          'INSERT INTO coupon_redemptions(coupon_code, user_id, order_id) VALUES($1,$2,$3)',
          [couponCode, req.userId, created.id],
        );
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
    const { notificationId: placedNotificationId, customerEmail, itemSummary, needsCheckout, restaurantName, ...publicOrder } = order;
    if (needsCheckout) {
      try {
        const session = await createOrderCheckoutSession({
          orderId: order.id,
          userId: req.userId!,
          email: customerEmail || '',
          restaurantName,
          totalCents: order.totalCents,
          itemSummary,
          // Stripe returns the customer to the origin they are signed in on.
          returnOrigin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        });
        await pool.query(
          'UPDATE orders SET stripe_checkout_session_id=$2, updated_at=now() WHERE id=$1',
          [order.id, session.sessionId],
        );
        return res.status(201).json({ order: { ...publicOrder, restaurantName }, checkoutUrl: session.url });
      } catch (error) {
        const notificationId = await cancelUnpaidStripeOrder(order.id, 'Stripe checkout could not be started.');
        if (notificationId) void dispatchNotification(notificationId);
        if (error instanceof StripeConfigError) return res.status(503).json({ error: error.message });
        console.error('Stripe checkout session failed', error);
        return res.status(502).json({ error: 'Unable to start Stripe checkout. Please try again.' });
      }
    }
    if (placedNotificationId) void dispatchNotification(placedNotificationId);
    return res.status(201).json({ order: { ...publicOrder, restaurantName } });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (sendGeocodeError(error, res)) return;
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});
