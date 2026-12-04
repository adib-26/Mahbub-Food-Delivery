import {
  analyticsRangeSchema,
  auth,
  deleteStoredFiles,
  ensureRiderProfile,
  expireStalePendingOrdersIfDue,
  formatAdminAnalyticsCsv,
  formatRiderPayoutPolicy,
  getAdminAnalytics,
  isAdmin,
  lockRiderVerificationProfile,
  malaysiaDate,
  pageLimitSchema,
  pool,
  presentFileUrl,
  resetRiderVerification,
  riderDocumentSetError,
  riderPayoutPolicy,
  riderPayoutPolicySchema,
  riderPayoutQueueQuerySchema,
  riderPayoutUpdateSchema,
  riderProfile,
  riderVerificationCancellationSchema,
  riderVerificationPrerequisiteError,
  riderVerificationReviewSchema,
  router,
  tx,
  z,
  type RiderPayoutPolicyRecord,
} from './routeContext';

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
    const payoutId = z.uuid().parse(req.params.id);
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
    const query = z.object({
      limit: pageLimitSchema,
      offset: z.coerce.number().int().min(0).max(10_000).default(0),
    }).parse(req.query);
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
                rp.verification_submitted_at DESC NULLS LAST, u.created_at DESC
       LIMIT $1 OFFSET $2`,
      [query.limit + 1, query.offset],
    );
    const page = riders.rows.slice(0, query.limit);
    // Document links are signed and expire, so they only work for the administrator who loaded this list.
    return res.json({
      riders: page.map((rider) => ({
        ...rider,
        documents: (rider.documents as Array<{ documentUrl: string | null }>).map((document) => ({ ...document, documentUrl: presentFileUrl(document.documentUrl) })),
      })),
      nextOffset: riders.rows.length > query.limit ? query.offset + query.limit : null,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/admin/restaurants', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const listing = z.object({ listing: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING') }).parse(req.query);
    const restaurants = await pool.query(
      `SELECT r.id, r.name, r.city, r.status, r.listing_status AS "listingStatus", r.updated_at AS "updatedAt",
              u.full_name AS "ownerName", u.email AS "ownerEmail"
       FROM restaurants r
       LEFT JOIN users u ON u.id = r.owner_user_id
       WHERE r.listing_status = $1
       ORDER BY r.updated_at DESC
       LIMIT 100`,
      [listing.listing],
    );
    return res.json({ restaurants: restaurants.rows });
  } catch (error) {
    next(error);
  }
});

router.post('/admin/restaurants/:id/listing', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const restaurantId = z.uuid().parse(req.params.id);
    const decision = z.object({ decision: z.enum(['APPROVED', 'REJECTED']) }).parse(req.body).decision;
    const restaurant = (await pool.query(
      `UPDATE restaurants SET listing_status=$2, updated_at=now()
       WHERE id=$1
       RETURNING id, name, listing_status AS "listingStatus"`,
      [restaurantId, decision],
    )).rows[0];
    if (!restaurant) return res.status(404).json({ error: 'Restaurant not found' });
    return res.json({ restaurant });
  } catch (error) {
    next(error);
  }
});

router.patch('/admin/riders/:userId/verification', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const userId = z.uuid().parse(req.params.userId);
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
        const storedDocuments = await client.query<{ document_type: string; expires_at: string | null; status: string }>(
          `SELECT document_type, expires_at::text AS expires_at, status FROM rider_verification_documents WHERE rider_user_id=$1`,
          [userId],
        );
        const documentError = riderDocumentSetError(storedDocuments.rows.map((document) => ({
          documentType: document.document_type,
          expiresAt: document.expires_at,
          status: document.status,
        })), malaysiaDate());
        if (documentError) return documentError;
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
    const userId = z.uuid().parse(req.params.userId);
    const documentId = z.uuid().parse(req.params.documentId);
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
    const userId = z.uuid().parse(req.params.userId);
    const documentId = z.uuid().parse(req.params.documentId);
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
    const userId = z.uuid().parse(req.params.userId);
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
    await expireStalePendingOrdersIfDue();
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
    await expireStalePendingOrdersIfDue();
    const { range } = z.object({ range: analyticsRangeSchema }).parse(req.query);
    const analytics = await getAdminAnalytics(pool, range);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mahbub-platform-analytics-${range}.csv"`);
    return res.send(formatAdminAnalyticsCsv(analytics));
  } catch (error) {
    next(error);
  }
});
