import {
  EmailNotVerifiedError,
  addOrderStatusEvent,
  cancellationRequestJsonSql,
  dispatchablePaymentSql,
  hasOpenCancellationRequest,
  queueOrderNotification,
  restaurantOrderActionSchema,
  restoreLoyaltyRewardForOrder,
  OrderValidationError,
  StagedUploads,
  analyticsRangeSchema,
  assertEmailVerified,
  auth,
  deleteStoredFiles,
  dispatchNotification,
  dispatchNotificationsInBackground,
  expireStalePendingOrdersIfDue,
  formatOwnerAnalyticsCsv,
  geocodeRestaurantAddress,
  getOwnerAnalytics,
  isPastAcceptanceWindow,
  isRefundableCardPayment,
  isRider,
  menuCategorySchema,
  menuItemAvailabilitySchema,
  menuItemSchema,
  ownedRestaurantId,
  pendingOrderExpiryHours,
  pool,
  promotionNotifyCooldownHours,
  queueRestaurantPromotionNotifications,
  refundStripeOrder,
  resolveImageInput,
  restaurantIdQuerySchema,
  restaurantProfileColumns,
  restaurantProfileSchema,
  restaurantStatusUpdateSchema,
  riderRestaurantError,
  router,
  sendGeocodeError,
  shouldNotifyPromotion,
  tx,
  validCoordinates,
  withMenuItemImageUrl,
  withRestaurantImageUrls,
  writeMenuItemConfiguration,
  z,
  type MenuItemInput,
  type StoredMenuDiscount,
} from './routeContext';

router.get('/owner/restaurants', auth, async (req, res, next) => {
  try {
    const restaurants = await pool.query(
      `SELECT r.id, r.name, r.description, r.city, r.logo_url AS "logoUrl", r.banner_url AS "bannerUrl",
              r.cuisine_categories AS "cuisineCategories", r.status, r.listing_status AS "listingStatus",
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
        `SELECT ${restaurantProfileColumns}
         FROM restaurants WHERE id=$1 AND owner_user_id=$2`,
        [restaurantId, req.userId],
      )
    ).rows[0];
    return res.json({ restaurant: restaurant ? withRestaurantImageUrls(restaurant) : null });
  } catch (error) {
    next(error);
  }
});

// Lets a kitchen pause or resume orders in one tap, without re-saving (and re-geocoding)
// the whole profile.
router.patch('/owner/restaurant/status', auth, async (req, res, next) => {
  try {
    const { status } = restaurantStatusUpdateSchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const restaurant = (
      await pool.query(
        `UPDATE restaurants SET status=$3, updated_at=now() WHERE id=$1 AND owner_user_id=$2
         RETURNING ${restaurantProfileColumns}`,
        [restaurantId, req.userId, status],
      )
    ).rows[0];
    if (!restaurant) return res.status(404).json({ error: 'Restaurant profile not found' });
    return res.json({ restaurant: withRestaurantImageUrls(restaurant) });
  } catch (error) {
    next(error);
  }
});


router.post('/owner/restaurant', auth, async (req, res, next) => {
  try {
    const body = restaurantProfileSchema.parse(req.body);
    await assertEmailVerified(req.userId!);
    // Taking on a restaurant switches the account to the owner role, which would strand a
    // rider's active delivery and remove their rider workspace.
    if (await isRider(req.userId!)) return res.status(403).json({ error: riderRestaurantError });
    const coordinates = await geocodeRestaurantAddress(body.address, body.city);
    const uploads = await StagedUploads.stage({ logo: body.logoUrl, banner: body.bannerUrl }, 'public');
    let restaurant;
    try {
      const logo = resolveImageInput(body.logoUrl, null, uploads, 'logo');
      const banner = resolveImageInput(body.bannerUrl, null, uploads, 'banner');
      restaurant = await tx(async (client) => {
        await client.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
        return (
          await client.query(
            `INSERT INTO restaurants(owner_user_id, name, description, phone, address, city, latitude, longitude, logo_url, banner_url, business_hours, cuisine_categories, cuisine, delivery_radius_km, minimum_order_cents, status, listing_status, owner_assigned_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'PENDING',now())
             RETURNING ${restaurantProfileColumns}`,
            [req.userId, body.name, body.description || null, body.phone, body.address, body.city, coordinates.latitude, coordinates.longitude, logo, banner, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status],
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
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (sendGeocodeError(error, res)) return;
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
    const currentLocation = (
      await pool.query<{ address: string | null; city: string; latitude: number | null; longitude: number | null }>(
        'SELECT address, city, latitude, longitude FROM restaurants WHERE id=$1 AND owner_user_id=$2',
        [restaurantId, req.userId],
      )
    ).rows[0];
    if (!currentLocation) return res.status(404).json({ error: 'Restaurant profile not found' });
    const existingCoordinates = validCoordinates(currentLocation.latitude, currentLocation.longitude);
    const sameLocation = currentLocation.address === body.address && currentLocation.city === body.city;
    const coordinates = sameLocation && existingCoordinates
      ? existingCoordinates
      : await geocodeRestaurantAddress(body.address, body.city);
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
                 minimum_order_cents=$13, status=$14, latitude=$15, longitude=$16, updated_at=now()
             WHERE owner_user_id=$1 AND id=$17
             RETURNING ${restaurantProfileColumns}`,
            [req.userId, body.name, body.description || null, body.phone, body.address, body.city, logo, banner, JSON.stringify(body.businessHours), body.cuisineCategories, body.cuisineCategories[0], body.deliveryRadiusKm, body.minimumOrderCents, body.status, coordinates.latitude, coordinates.longitude, restaurantId],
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
    if (sendGeocodeError(error, res)) return;
    next(error);
  }
});

router.post('/owner/restaurant/:id/claim', auth, async (req, res, next) => {
  try {
    const restaurantId = z.uuid().parse(req.params.id);
    await assertEmailVerified(req.userId!);
    if (await isRider(req.userId!)) return res.status(403).json({ error: riderRestaurantError });
    const restaurant = await tx(async (client) => {
      // owner_assigned_at scopes the new owner's order list to orders placed from now on,
      // so claiming a listing never reveals earlier customers' names, phones or addresses.
      const claimed = (
        await client.query(
          `UPDATE restaurants
           SET owner_user_id=$2, owner_assigned_at=now(), listing_status='PENDING', status='CLOSED', updated_at=now()
           WHERE id=$1 AND owner_user_id IS NULL
           RETURNING id, name, description, phone, address, city, logo_url AS "logoUrl", banner_url AS "bannerUrl",
                     business_hours AS "businessHours", cuisine_categories AS "cuisineCategories",
                     delivery_radius_km::float AS "deliveryRadiusKm", minimum_order_cents AS "minimumOrderCents",
                     status, listing_status AS "listingStatus", created_at AS "createdAt", updated_at AS "updatedAt"`,
          [restaurantId, req.userId],
        )
      ).rows[0];
      if (claimed) await client.query("UPDATE users SET role='RESTAURANT', updated_at=now() WHERE id=$1", [req.userId]);
      return claimed;
    });
    if (!restaurant) return res.status(409).json({ error: 'This restaurant is already managed or no longer available.' });
    return res.json({ restaurant: withRestaurantImageUrls(restaurant) });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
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

// "Sold out" in one tap. Unlike a full edit, this keeps the item's option IDs, so carts
// that already hold the item stay valid when it comes back.
router.patch('/owner/menu/items/:id/availability', auth, async (req, res, next) => {
  try {
    const menuItemId = z.uuid().parse(req.params.id);
    const { isAvailable } = menuItemAvailabilitySchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const item = (
      await pool.query(
        `UPDATE menu_items SET is_available=$3, updated_at=now() WHERE id=$1 AND restaurant_id=$2
         RETURNING id, is_available AS "isAvailable"`,
        [menuItemId, restaurantId, isAvailable],
      )
    ).rows[0];
    if (!item) return res.status(404).json({ error: 'Menu item not found' });
    return res.json({ item });
  } catch (error) {
    next(error);
  }
});

router.post('/owner/menu/items/:id/promotion/notify', auth, async (req, res, next) => {
  try {
    const menuItemId = z.uuid().parse(req.params.id);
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


router.get('/owner/analytics', auth, async (req, res, next) => {
  try {
    await expireStalePendingOrdersIfDue();
    const query = z.object({
      restaurantId: z.uuid().optional(),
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
    await expireStalePendingOrdersIfDue();
    const query = z.object({
      restaurantId: z.uuid().optional(),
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
    await expireStalePendingOrdersIfDue();
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    // Active orders come first, oldest first, so the order closest to auto-cancelling is at
    // the top. Finished orders follow, newest first, capped so a busy kitchen's poll stays small.
    const orders = await pool.query(
      `SELECT o.id, o.status, o.payment_method AS "paymentMethod", o.payment_status AS "paymentStatus", o.stripe_dispute_status AS "disputeStatus", o.total_cents AS "totalCents", COALESCE(o.subtotal_cents, o.total_cents) AS "subtotalCents",
              o.discount_cents AS "discountCents", o.coupon_code AS "couponCode", o.delivery_address AS "deliveryAddress",
              o.created_at AS "createdAt", o.updated_at AS "updatedAt", o.paid_at AS "paidAt",
              CASE WHEN o.status='PENDING' THEN COALESCE(o.paid_at, o.created_at) + ($2::numeric * interval '1 hour') END AS "acceptBy",
              customer.full_name AS "customerName",
              COALESCE(NULLIF(o.delivery_address->>'phone', ''), customer.phone) AS "customerPhone",
              rider.full_name AS "riderName",
              (SELECT MAX(e.created_at) FROM order_status_events e WHERE e.order_id=o.id AND e.status='PICKED_UP') AS "pickedUpAt",
              ${cancellationRequestJsonSql} AS "cancellationRequest",
              COALESCE((SELECT json_agg(json_build_object('itemName', oi.item_name, 'quantity', oi.quantity, 'lineTotalCents', oi.line_total_cents, 'selections', oi.selections) ORDER BY oi.created_at)
                        FROM order_items oi WHERE oi.order_id=o.id), '[]'::json) AS items
       FROM orders o
       JOIN restaurants r ON r.id=o.restaurant_id
       JOIN users customer ON customer.id=o.user_id
       LEFT JOIN users rider ON rider.id=o.rider_user_id
       WHERE o.restaurant_id=$1
         AND o.payment_status <> 'UNPAID'
         -- Owners only see customers' details for orders placed while they managed the restaurant.
         AND o.created_at >= COALESCE(r.owner_assigned_at, r.created_at)
       ORDER BY CASE o.status WHEN 'PENDING' THEN 0 WHEN 'CONFIRMED' THEN 1 WHEN 'PREPARING' THEN 2 WHEN 'READY' THEN 3 WHEN 'PICKED_UP' THEN 4 ELSE 5 END,
                CASE WHEN o.status IN ('PENDING','CONFIRMED','PREPARING','READY','PICKED_UP') THEN COALESCE(o.paid_at, o.created_at) END ASC,
                o.created_at DESC
       LIMIT 200`,
      [restaurantId, pendingOrderExpiryHours],
    );
    return res.json({ orders: orders.rows });
  } catch (error) {
    next(error);
  }
});

const ownerOrderTransitions = {
  ACCEPT: { from: ['PENDING'], to: 'CONFIRMED' },
  REJECT: { from: ['PENDING'], to: 'CANCELLED' },
  PREPARE: { from: ['CONFIRMED'], to: 'PREPARING' },
  READY: { from: ['PREPARING'], to: 'READY' },
  // An accepted order can still be cancelled (sold out, kitchen problem) until a rider takes it.
  CANCEL: { from: ['CONFIRMED', 'PREPARING', 'READY'], to: 'CANCELLED' },
  // The answer to a customer's cancellation request: cancel and refund, or keep the order.
  APPROVE_CANCELLATION: { from: ['CONFIRMED', 'PREPARING', 'READY'], to: 'CANCELLED' },
  DECLINE_CANCELLATION: { from: ['CONFIRMED', 'PREPARING', 'READY'], to: null },
} as const;

router.patch('/owner/orders/:id', auth, async (req, res, next) => {
  try {
    const body = restaurantOrderActionSchema.parse(req.body);
    const restaurantId = await ownedRestaurantId(req.userId!, restaurantIdQuerySchema.parse(req.query).restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const transition = ownerOrderTransitions[body.action];
    const orderId = z.uuid().parse(req.params.id);
    const order = await tx(async (client) => {
      const current = (
        await client.query<{
          id: string; user_id: string; status: string; payment_method: string; payment_status: string;
          total_cents: number; rider_user_id: string | null; created_at: Date; paid_at: Date | null;
          cancellation_request_status: string | null;
        }>(
          `SELECT o.id, o.user_id, o.status, o.payment_method, o.payment_status, o.total_cents, o.rider_user_id, o.created_at, o.paid_at,
                  o.cancellation_request_status
           FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
           WHERE o.id=$1 AND o.restaurant_id=$2 AND o.created_at >= COALESCE(r.owner_assigned_at, r.created_at)
           FOR UPDATE OF o`,
          [orderId, restaurantId],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.payment_status === 'UNPAID') throw new OrderValidationError('This order is still waiting for Stripe payment');
      const openRequest = hasOpenCancellationRequest({
        status: current.status,
        paymentMethod: current.payment_method,
        paymentStatus: current.payment_status,
        totalCents: current.total_cents,
        riderUserId: current.rider_user_id,
        cancellationRequestStatus: current.cancellation_request_status,
      });
      const answersRequest = body.action === 'APPROVE_CANCELLATION' || body.action === 'DECLINE_CANCELLATION';
      if (answersRequest && !openRequest) {
        throw new OrderValidationError(
          current.status === 'CANCELLED'
            ? 'This order was already cancelled.'
            : current.rider_user_id
              ? 'A rider already has this order, so the cancellation request was closed.'
              : 'There is no open cancellation request for this order.',
        );
      }
      // The customer is waiting to hear whether the order goes ahead, so the kitchen answers first.
      if (openRequest && (body.action === 'PREPARE' || body.action === 'READY')) {
        throw new OrderValidationError('The customer asked to cancel this order. Approve or decline the request first.');
      }
      if (body.action === 'DECLINE_CANCELLATION') {
        const declined = (
          await client.query(
            `UPDATE orders SET cancellation_request_status='DECLINED', cancellation_responded_at=now(), cancellation_response_note=$2, updated_at=now()
             WHERE id=$1
             RETURNING id, status, payment_status AS "paymentStatus", updated_at AS "updatedAt"`,
            [current.id, body.note],
          )
        ).rows[0];
        await addOrderStatusEvent(client, current.id, current.status, req.userId!, body.note, 'CANCELLATION_DECLINED');
        const notificationId = await queueOrderNotification(client, current.id, 'CANCELLATION_DECLINED', req.userId, body.note);
        return { ...declined, notificationId, refundsPayment: false };
      }
      const nextStatus: string = transition.to ?? current.status;
      if (!(transition.from as readonly string[]).includes(current.status) || ((body.action === 'CANCEL' || body.action === 'APPROVE_CANCELLATION') && current.rider_user_id)) {
        throw new OrderValidationError(
          current.status === 'CANCELLED'
            ? 'This order was already cancelled.'
            : body.action === 'CANCEL'
              ? 'A rider already has this order, so it can no longer be cancelled from the kitchen.'
              : `This order cannot be marked ${nextStatus.toLowerCase()} right now`,
        );
      }
      if (nextStatus !== 'CANCELLED') {
        // Never cook (or hand to a rider) an order whose card payment was refunded.
        if (current.payment_method === 'STRIPE' && current.payment_status !== 'PAID' && current.payment_status !== 'PARTIALLY_REFUNDED') {
          throw new OrderValidationError('The card payment for this order was refunded, so it cannot go ahead. Reject or cancel it instead.');
        }
        if (body.action === 'ACCEPT' && isPastAcceptanceWindow(current)) {
          throw new OrderValidationError(`This order waited more than ${pendingOrderExpiryHours} hour${pendingOrderExpiryHours === 1 ? '' : 's'} and is being cancelled automatically.`);
        }
      }
      // Cancelling a card order refunds the customer, and any redeemed loyalty reward is returned.
      // Cancelling for any reason also settles an open cancellation request from the customer.
      // Only agreeing to that request counts as the customer's cancellation (cash-order limits).
      const refundsPayment = nextStatus === 'CANCELLED' && isRefundableCardPayment(current);
      const updated = (
        await client.query(
          `UPDATE orders
           SET status=$2, payment_status=CASE WHEN $3 THEN 'REFUND_PENDING' ELSE payment_status END,
               cancellation_request_status=CASE WHEN $4 AND cancellation_request_status='PENDING' THEN 'APPROVED' ELSE cancellation_request_status END,
               cancellation_responded_at=CASE WHEN $4 AND cancellation_request_status='PENDING' THEN now() ELSE cancellation_responded_at END,
               customer_cancelled_at=CASE WHEN $5 THEN now() ELSE customer_cancelled_at END,
               updated_at=now()
           WHERE id=$1
           RETURNING id, status, payment_status AS "paymentStatus", updated_at AS "updatedAt"`,
          [current.id, nextStatus, refundsPayment, nextStatus === 'CANCELLED', body.action === 'APPROVE_CANCELLATION'],
        )
      ).rows[0];
      if (nextStatus === 'CANCELLED') await restoreLoyaltyRewardForOrder(client, current.id);
      const eventNote = body.action === 'APPROVE_CANCELLATION'
        ? 'Cancelled at the customer’s request.'
        : body.note;
      await addOrderStatusEvent(client, current.id, nextStatus, req.userId!, eventNote);
      const notificationId = nextStatus === 'CONFIRMED'
        ? await queueOrderNotification(client, current.id, 'ORDER_ACCEPTED', req.userId)
        : nextStatus === 'CANCELLED'
          ? await queueOrderNotification(
            client,
            current.id,
            'ORDER_CANCELLED',
            req.userId,
            body.action === 'APPROVE_CANCELLATION' ? 'The restaurant agreed to your cancellation request.' : body.note,
          )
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
