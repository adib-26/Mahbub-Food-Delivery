import {
  OrderValidationError,
  auth,
  createSupportTicketSchema,
  customerReviewSchema,
  ensureLoyaltyRewardCoupons,
  isAdmin,
  pool,
  router,
  supportMessageUserLimit,
  supportTicketMessageSchema,
  supportTicketQueueQuerySchema,
  supportTicketUpdateSchema,
  supportTicketUserLimit,
  tx,
  z,
  type LoyaltyRewardCoupon,
} from './routeContext';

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

router.post('/support-tickets', auth, supportTicketUserLimit, async (req, res, next) => {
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
    const ticketId = z.uuid().parse(req.params.id);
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

router.post('/support-tickets/:id/messages', auth, supportMessageUserLimit, async (req, res, next) => {
  try {
    const ticketId = z.uuid().parse(req.params.id);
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
    const ticketId = z.uuid().parse(req.params.id);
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
    const ticketId = z.uuid().parse(req.params.id);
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
    const ticketId = z.uuid().parse(req.params.id);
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
    // Owners can order from their own kitchen (for example to test it), but their reviews
    // would skew the public rating.
    if (body.target === 'RESTAURANT') {
      const ownsRestaurant = await pool.query('SELECT 1 FROM restaurants WHERE id=$1 AND owner_user_id=$2', [recipientId, req.userId]);
      if (ownsRestaurant.rowCount) return res.status(403).json({ error: 'You cannot review a restaurant you manage' });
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
