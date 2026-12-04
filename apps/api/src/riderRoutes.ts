import {
  EmailNotVerifiedError,
  OrderValidationError,
  StagedUploads,
  activeRiderOrders,
  addOrderStatusEvent,
  assertEmailVerified,
  auth,
  availableRiderOrders,
  deleteStoredFiles,
  deliveryCompletionSchema,
  dispatchNotification,
  ensureLoyaltyRewardCoupons,
  ensureRiderProfile,
  hasActiveVehicleDetailsChanged,
  isRider,
  lockRiderVerificationProfile,
  loyaltyRewardValueCents,
  malaysiaDate,
  mapsDirectionsUrl,
  pool,
  queueOrderNotification,
  queueUserNotification,
  resetRiderVerification,
  riderAvailabilitySchema,
  riderDocumentSetError,
  riderEligibilityError,
  riderLocationSchema,
  riderPayoutPolicy,
  riderProfile,
  riderProfileUpdateSchema,
  riderReleaseSchema,
  riderSuspendedError,
  riderVehicleSchema,
  riderVerificationCancellationSchema,
  riderVerificationPrerequisiteError,
  riderVerificationSubmissionSchema,
  router,
  tx,
  z,
  type RiderVehicleMutationRecord,
} from './routeContext';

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
    await assertEmailVerified(req.userId!);
    const body = riderVerificationSubmissionSchema.parse(req.body);
    // Identity documents are private files: only signed, short-lived links ever reach a browser.
    const uploads = await StagedUploads.stage(
      Object.fromEntries(body.documents.map((document, index) => [`document${index}`, document.documentUrl])),
      'private',
    );
    let outcome: { error?: string; replaced: Array<string | null>; message?: string };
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
        const storedDocuments = await client.query<{ document_type: string; expires_at: string | null; status: string }>(
          `SELECT document_type, expires_at::text AS expires_at, status
           FROM rider_verification_documents WHERE rider_user_id=$1`,
          [req.userId],
        );
        const documentError = riderDocumentSetError(storedDocuments.rows.map((document) => ({
          documentType: document.document_type,
          expiresAt: document.expires_at,
          status: document.status,
        })), malaysiaDate());
        if (documentError) {
          await client.query(
            `UPDATE rider_profiles SET verification_status='DRAFT', availability_status='OFFLINE', updated_at=now()
             WHERE user_id=$1 AND verification_status <> 'SUSPENDED'`,
            [req.userId],
          );
          return { replaced, message: documentError };
        }
        await client.query(
          `UPDATE rider_profiles SET verification_status='PENDING', availability_status='OFFLINE',
                                     verification_submitted_at=now(), verified_at=NULL, verified_by_user_id=NULL,
                                     verification_note=NULL, updated_at=now() WHERE user_id=$1`,
          [req.userId],
        );
        return { replaced, message: 'Verification documents submitted for review.' };
      });
    } catch (error) {
      await uploads.discard();
      throw error;
    }
    // Removes the uploaded file when a check failed before it was used.
    await uploads.settle();
    if (outcome.error) return res.status(409).json({ error: outcome.error });
    await deleteStoredFiles(outcome.replaced);
    return res.json({ profile: await riderProfile(req.userId!), message: outcome.message });
  } catch (error) {
    if (error instanceof EmailNotVerifiedError) return res.status(403).json({ error: error.message });
    if (error instanceof OrderValidationError) return res.status(400).json({ error: error.message });
    next(error);
  }
});

router.delete('/rider/verification/documents/:documentId', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const documentId = z.uuid().parse(req.params.documentId);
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
      const storedDocuments = await pool.query<{ document_type: string; expires_at: string | null; status: string }>(
        `SELECT document_type, expires_at::text AS expires_at, status FROM rider_verification_documents WHERE rider_user_id=$1`,
        [req.userId],
      );
      const documentError = riderDocumentSetError(storedDocuments.rows.map((document) => ({
        documentType: document.document_type,
        expiresAt: document.expires_at,
        status: document.status,
      })), malaysiaDate());
      if (documentError) return res.status(409).json({ error: documentError });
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
      return res.json({
        orders: [],
        profile,
        availabilityReason: eligibilityError || (profile.availabilityStatus === 'ON_DELIVERY' ? 'Finish your current delivery to see new ready orders.' : 'Switch online to receive ready orders.'),
      });
    }
    return res.json({ orders: await availableRiderOrders(req.userId!), profile });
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
      !eligibilityError && profile.availabilityStatus === 'ONLINE' ? availableRiderOrders(req.userId!) : Promise.resolve([]),
      // "Today" and "this week" follow the Malaysian calendar, whatever time zone the database uses.
      // Unpaid earnings include records operations approved but has not paid yet.
      pool.query(
        `WITH bounds AS (
           SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kuala_Lumpur') AT TIME ZONE 'Asia/Kuala_Lumpur' AS day_start,
                  date_trunc('week', now() AT TIME ZONE 'Asia/Kuala_Lumpur') AT TIME ZONE 'Asia/Kuala_Lumpur' AS week_start
         )
         SELECT COALESCE(SUM(gross_cents) FILTER (WHERE earned_at >= bounds.day_start), 0)::int AS "todayGrossCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE earned_at >= bounds.week_start), 0)::int AS "weekGrossCents",
                COALESCE(SUM(gross_cents) FILTER (WHERE payout_status IN ('PENDING','APPROVED')), 0)::int AS "pendingCents",
                COUNT(*) FILTER (WHERE earned_at >= bounds.day_start)::int AS "todayTripCount"
         FROM bounds LEFT JOIN rider_earnings ON rider_user_id=$1
         GROUP BY bounds.day_start, bounds.week_start`,
        [req.userId],
      ),
      pool.query(
        `SELECT to_char(date_trunc('day', e.earned_at AT TIME ZONE 'Asia/Kuala_Lumpur'), 'YYYY-MM-DD') AS date, COUNT(*)::int AS "tripCount",
                COALESCE(SUM(e.gross_cents), 0)::int AS "grossCents"
         FROM rider_earnings e
         WHERE e.rider_user_id=$1 AND e.earned_at >= now() - interval '7 days'
         GROUP BY 1 ORDER BY 1 DESC`,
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
      availabilityReason: eligibilityError || (profile.availabilityStatus === 'ON_DELIVERY'
        ? 'Finish your current delivery to see new ready orders.'
        : profile.availabilityStatus !== 'ONLINE' ? 'Switch online to receive ready orders.' : null),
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

const pickupClosedRequestNote = 'A rider had already collected your order, so it could not be cancelled.';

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
      if (profile.availability_status !== 'ONLINE') {
        throw new OrderValidationError(profile.availability_status === 'ON_DELIVERY'
          ? 'Complete your current delivery before accepting another pickup'
          : 'Switch online before accepting a delivery');
      }
      const storedDocuments = await client.query<{ document_type: string; expires_at: string | null; status: string }>(
        `SELECT document_type, expires_at::text AS expires_at, status FROM rider_verification_documents WHERE rider_user_id=$1`,
        [req.userId],
      );
      const documentError = riderDocumentSetError(storedDocuments.rows.map((document) => ({
        documentType: document.document_type,
        expiresAt: document.expires_at,
        status: document.status,
      })), malaysiaDate());
      if (documentError) throw new OrderValidationError(documentError);
      const active = await client.query("SELECT 1 FROM orders WHERE rider_user_id=$1 AND status='PICKED_UP' LIMIT 1 FOR UPDATE", [req.userId]);
      if (active.rowCount) throw new OrderValidationError('Complete your current delivery before accepting another pickup');
      const current = (
        await client.query<{ id: string; status: string; rider_user_id: string | null; user_id: string; payment_method: string; payment_status: string; cancellation_request_status: string | null }>(
          'SELECT id, status, rider_user_id, user_id, payment_method, payment_status, cancellation_request_status FROM orders WHERE id=$1 FOR UPDATE',
          [req.params.id],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.status !== 'READY' || current.rider_user_id) throw new OrderValidationError('This order is no longer available for pickup');
      // The same rules as the dispatch list, re-checked under the row lock: a rider never
      // carries their own order, and a refunded card order is not dispatched.
      if (current.user_id === req.userId) throw new OrderValidationError('You cannot deliver an order you placed yourself');
      if (current.payment_method === 'STRIPE' && current.payment_status !== 'PAID' && current.payment_status !== 'PARTIALLY_REFUNDED') {
        throw new OrderValidationError('This order is no longer available for pickup');
      }
      // A cancellation request the restaurant did not answer before handing the order over is closed.
      const closesRequest = current.cancellation_request_status === 'PENDING';
      const updated = (
        await client.query(
          `UPDATE orders SET rider_user_id=$2, status='PICKED_UP',
                  cancellation_request_status=CASE WHEN $3 THEN 'DECLINED' ELSE cancellation_request_status END,
                  cancellation_responded_at=CASE WHEN $3 THEN now() ELSE cancellation_responded_at END,
                  cancellation_response_note=CASE WHEN $3 THEN $4 ELSE cancellation_response_note END,
                  updated_at=now()
           WHERE id=$1
           RETURNING id, status, updated_at AS "updatedAt"`,
          [current.id, req.userId, closesRequest, pickupClosedRequestNote],
        )
      ).rows[0];
      await client.query("UPDATE rider_profiles SET availability_status='ON_DELIVERY', updated_at=now() WHERE user_id=$1", [req.userId]);
      await addOrderStatusEvent(client, current.id, 'PICKED_UP', req.userId!);
      if (closesRequest) await addOrderStatusEvent(client, current.id, 'PICKED_UP', undefined, pickupClosedRequestNote, 'CANCELLATION_DECLINED');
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

// Accepting a delivery assigns it at once, so a rider who cannot finish it (breakdown,
// accepted by mistake) needs a way out. The order goes back to the ready queue for another
// rider, and the reason is kept on the order timeline for operations.
router.post('/rider/orders/:id/release', auth, async (req, res, next) => {
  try {
    if (!(await isRider(req.userId!))) return res.status(403).json({ error: 'Rider access is required' });
    const orderId = z.uuid().parse(req.params.id);
    const { reason } = riderReleaseSchema.parse(req.body);
    const order = await tx(async (client) => {
      const current = (
        await client.query<{ id: string; status: string }>(
          'SELECT id, status FROM orders WHERE id=$1 AND rider_user_id=$2 FOR UPDATE',
          [orderId, req.userId],
        )
      ).rows[0];
      if (!current) return undefined;
      if (current.status !== 'PICKED_UP') throw new OrderValidationError('Only a delivery in progress can be released');
      const updated = (
        await client.query(
          `UPDATE orders SET status='READY', rider_user_id=NULL, updated_at=now() WHERE id=$1
           RETURNING id, status, updated_at AS "updatedAt"`,
          [current.id],
        )
      ).rows[0];
      await client.query(
        "UPDATE rider_profiles SET availability_status=CASE WHEN verification_status='APPROVED' THEN 'ONLINE' ELSE 'OFFLINE' END, updated_at=now() WHERE user_id=$1",
        [req.userId],
      );
      await addOrderStatusEvent(client, current.id, 'READY', req.userId!, `Rider released the delivery: ${reason}`);
      return updated;
    });
    if (!order) return res.status(404).json({ error: 'Assigned delivery not found' });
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
