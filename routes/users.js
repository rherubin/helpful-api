const EMAIL_REGEX = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
function isValidEmail(email) {
  return typeof email === 'string' && email.length <= 254 && EMAIL_REGEX.test(email);
}

const express = require('express');
const { createAuthenticateToken } = require('../middleware/auth');
const { userUpdateLimiter } = require('../middleware/security');

// Helper function to filter sensitive fields from user objects
function filterUserData(user) {
  if (!user) return null;
  // Remove secrets and internal columns. `is_premium` is returned as computed `premium`.
  const {
    password_hash,
    premium,
    is_premium,
    bypass_password,
    stripe_customer_id,
    ...filteredUser
  } = user;
  return filteredUser;
}

function createUserRoutes(
  userModel,
  authService,
  pairingService,
  orgCodeModel,
  pairingModel = null,
  stripeSubscriptionModel = null,
  stripeBillingService = null
) {
  const router = express.Router();
  const authenticateToken = createAuthenticateToken(authService);
  const authenticateAdminToken = createAuthenticateToken(authService, { allowAdmin: true });

  // Keep Stripe-granted premium when org entitlement is removed or incomplete.
  // Mirrors StripeBillingService.syncPremiumForUser (org OR Stripe), inverted:
  // profile updates must not stomp an active Stripe subscription's is_premium.
  async function hasActiveStripePremium(userId) {
    if (!stripeSubscriptionModel) return false;
    try {
      const active = await stripeSubscriptionModel.getActiveForUser(userId);
      return !!active;
    } catch (err) {
      console.warn('Failed to check active Stripe subscription for premium recompute:', err.message);
      return false;
    }
  }

  // Create user
  router.post('/', async (req, res) => {
    try {
      const { email, password } = req.body;

      // Validation
      if (!email || !password) {
        return res.status(400).json({
          error: 'Email and password are required'
        });
      }

      // Email validation
      if (!isValidEmail(email)) {
        return res.status(400).json({
          error: 'Invalid email format'
        });
      }

      const createdUser = await userModel.createUser({ email, password });

      // Get the complete user object for token generation
      const user = await userModel.getUserById(createdUser.id);

      // Automatically create a pairing request for the new user
      let pairingCode = null;
      try {
        const pairingResult = await pairingService.requestPairing(user.id);
        pairingCode = pairingResult.partner_code;
      } catch (pairingError) {
        // Log the pairing error but don't fail user creation
        console.warn('Failed to create automatic pairing request for new user:', pairingError.message);
      }

      // Issue tokens for the new user
      const tokenPayload = await authService.issueTokensForUser(user);
      // Set Authorization header for convenience
      res.set('Authorization', `Bearer ${tokenPayload.access_token}`);

      // Get user's pairings
      let pairings = [];
      try {
        const pairingsResult = await pairingService.getUserPairings(user.id);
        pairings = pairingsResult.pairings || [];
      } catch (pairingError) {
        // Log the error but don't fail user creation
        console.warn('Failed to fetch pairings for new user:', pairingError.message);
      }

      // Filter out sensitive fields for the response
      const filteredUser = filterUserData(user);

      // New users can't have premium pairings yet, so premium is always false
      // Explicitly set as boolean to ensure iOS/Swift compatibility
      const userWithPremium = {
        ...filteredUser,
        premium: false
      };

      const response = {
        message: 'Account created successfully',
        user: userWithPremium,
        access_token: tokenPayload.access_token,
        refresh_token: tokenPayload.refresh_token,
        expires_in: tokenPayload.expires_in,
        refresh_expires_in: tokenPayload.refresh_expires_in,
        pairings: pairings
      };

      // Include pairing code in response if it was successfully created
      if (pairingCode) {
        response.pairing_code = pairingCode;
      }

      res.status(201).json(response);
    } catch (error) {
      if (error.message === 'Email already exists') {
        return res.status(409).json({ error: error.message });
      } else if (error.message.includes('Password must') || error.message.includes('Password contains')) {
        return res.status(400).json({ error: error.message });
      } else {
        return res.status(500).json({ error: 'Failed to create user' });
      }
    }
  });

  // Get deleted users (admin-only — regular user JWTs never carry type=admin)
  router.get('/deleted/all', authenticateAdminToken, async (req, res) => {
    try {
      if (req.user?.type !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
      }
      const deletedUsers = await userModel.getDeletedUsers();
      res.json(deletedUsers.map(filterUserData));
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch deleted users' });
    }
  });


  // Get user by ID (self only — mirrors PUT/DELETE ownership gate)
  router.get('/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      if (id !== userId) {
        return res.status(403).json({ error: 'Not authorized to view this user' });
      }

      const user = await userModel.getUserById(id);

      // Check if user has premium access via pairings or direct org_code assignment
      const hasPremiumPairing = await pairingService.pairingModel.userHasPremiumPairing(id);

      // Fetch org details to include in response
      let orgDetails = { org_name: null, org_city: null, org_state: null, duration_start: null, duration_end: null };
      if (user.org_code_id && orgCodeModel) {
        try {
          const orgCode = await orgCodeModel.getOrgCodeById(user.org_code_id);
          orgDetails = {
            org_name: orgCode.organization || null,
            org_city: orgCode.city || null,
            org_state: orgCode.state || null,
            duration_start: orgCode.duration_start || null,
            duration_end: orgCode.duration_end || null
          };
        } catch (err) {
          // Non-fatal — org code may have been deleted; leave fields null
        }
      } else {
        orgDetails = {
          org_name: user.org_name || null,
          org_city: user.org_city || null,
          org_state: user.org_state || null,
          duration_start: null,
          duration_end: null
        };
      }

      const userWithPremium = {
        ...filterUserData(user),
        premium: hasPremiumPairing || !!user.is_premium,
        ...orgDetails
      };

      res.status(200).json(userWithPremium);
    } catch (error) {
      if (error.message === 'User not found') {
        return res.status(404).json({ error: error.message });
      } else {
        return res.status(500).json({ error: 'Failed to fetch user' });
      }
    }
  });


  // Soft delete user (self only — mirrors PUT /:id ownership gate)
  router.delete('/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      if (id !== userId) {
        return res.status(403).json({ error: 'Not authorized to delete this user' });
      }

      // Cancel Stripe subscriptions before soft-delete so the account is not left
      // billed after access is revoked. Best-effort: soft-delete still proceeds if
      // Stripe cancel fails (webhook/sync hardening covers later events).
      let canceledStripeSubscriptions = [];
      if (stripeBillingService) {
        try {
          canceledStripeSubscriptions = await stripeBillingService.cancelActiveSubscriptionsForUser(id);
        } catch (billingError) {
          console.warn(
            'Warning: Failed to cancel Stripe subscriptions on user soft-delete:',
            billingError.message
          );
        }
      }

      // Revoke refresh sessions via authService's token model (may be null in tests).
      const refreshTokenModel = authService?.refreshTokenModel || null;

      const result = await userModel.softDeleteUser(id, pairingModel, refreshTokenModel);
      res.status(200).json({
        ...result,
        canceled_stripe_subscriptions: canceledStripeSubscriptions
      });
    } catch (error) {
      if (error.message === 'User not found or already deleted') {
        return res.status(404).json({ error: error.message });
      } else {
        return res.status(500).json({ error: 'Failed to delete user' });
      }
    }
  });

  // Restore soft deleted user (self only — JWT still valid after soft-delete)
  router.patch('/:id/restore', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      if (id !== userId) {
        return res.status(403).json({ error: 'Not authorized to restore this user' });
      }

      const result = await userModel.restoreUser(id);
      res.status(200).json(result);
    } catch (error) {
      if (error.message === 'User not found or not deleted') {
        return res.status(404).json({ error: error.message });
      } else {
        return res.status(500).json({ error: 'Failed to restore user' });
      }
    }
  });

  // Update user
  router.put('/:id', userUpdateLimiter, authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;
      
      // Users can only update their own profile
      if (id !== userId) {
        return res.status(403).json({ error: 'Not authorized to update this user' });
      }

      const { email, password, user_name, partner_name, children, org_code, org_name, org_city, org_state } = req.body;

      // Text profile fields must be strings (or null to clear). Arrays, objects,
      // numbers and booleans were previously coerced and stored as text.
      for (const [field, value] of Object.entries({ user_name, partner_name, org_name, org_city, org_state })) {
        if (value !== undefined && value !== null && typeof value !== 'string') {
          return res.status(400).json({ error: `${field} must be a string` });
        }
      }

      // Validate email format if provided
      if (email) {
        if (!isValidEmail(email)) {
          return res.status(400).json({
            error: 'Invalid email format'
          });
        }
      }

      const currentUser = await userModel.getUserById(id);
      const updateData = { email, password, user_name, partner_name, children };
      const hasNonEmptyText = (value) =>
        typeof value === 'string' && value.trim().length > 0;

      // Admin org selection via org_code (attach/detach)
      if (org_code !== undefined) {
        if (!orgCodeModel) {
          return res.status(500).json({ error: 'Org code validation unavailable' });
        }

        const isDetachRequest = org_code === null || (typeof org_code === 'string' && org_code.trim() === '');
        if (isDetachRequest) {
          updateData.org_code_id = null;
          updateData.org_name = null;
          updateData.org_city = null;
          updateData.org_state = null;
          // Do not wipe Stripe-granted premium when detaching org.
          updateData.is_premium = await hasActiveStripePremium(id);
        } else {
          if (typeof org_code !== 'string') {
            return res.status(400).json({ error: 'Invalid org code' });
          }

          let resolvedOrgCode;
          try {
            resolvedOrgCode = await orgCodeModel.getOrgCodeByCode(org_code.trim());
          } catch (err) {
            return res.status(400).json({ error: 'Invalid org code' });
          }

          // Reject expired org codes
          if (resolvedOrgCode.expires_at && new Date(resolvedOrgCode.expires_at) <= new Date()) {
            return res.status(400).json({ error: 'Org code has expired' });
          }

          updateData.org_code_id = resolvedOrgCode.id;
          updateData.org_name = null;
          updateData.org_city = null;
          updateData.org_state = null;
          updateData.is_premium = true;
        }
      }

      // Custom user-managed organization details (detaches admin org selection)
      const hasCustomOrgField =
        org_name !== undefined || org_city !== undefined || org_state !== undefined;
      if (org_code === undefined && hasCustomOrgField) {
        updateData.org_code_id = null;
        if (org_name !== undefined) updateData.org_name = org_name;
        if (org_city !== undefined) updateData.org_city = org_city;
        if (org_state !== undefined) updateData.org_state = org_state;

        const nextOrgName = org_name !== undefined ? org_name : currentUser.org_name;
        const nextOrgCity = org_city !== undefined ? org_city : currentUser.org_city;
        const nextOrgState = org_state !== undefined ? org_state : currentUser.org_state;
        const hasCompleteCustomOrg =
          hasNonEmptyText(nextOrgName) &&
          hasNonEmptyText(nextOrgCity) &&
          hasNonEmptyText(nextOrgState);

        // Incomplete custom org must not revoke an active Stripe subscription.
        updateData.is_premium = hasCompleteCustomOrg || await hasActiveStripePremium(id);
      }

      const updatedUser = await userModel.updateUser(id, updateData);

      // Keep the Stripe customer record (receipts, dashboard) in sync with the
      // account's email — best-effort, must not block the profile update itself.
      if (email && currentUser.email !== updatedUser.email && stripeBillingService) {
        try {
          await stripeBillingService.updateCustomerEmail(id, updatedUser.email);
        } catch (billingError) {
          console.warn('Warning: Failed to sync email to Stripe customer:', billingError.message);
        }
      }

      if (currentUser.org_code_id !== updatedUser.org_code_id) {
        try {
          await userModel.logOrgCodeLinkChange(
            id,
            userId,
            currentUser.org_code_id,
            updatedUser.org_code_id
          );
        } catch (auditError) {
          console.warn('Failed to write org code linkage audit log:', auditError.message);
        }
      }

      // Compute premium status (org_code assignment or premium pairing)
      const hasPremiumPairing = await pairingService.pairingModel.userHasPremiumPairing(id);

      // Fetch org details to include in response
      let orgDetails = { org_name: null, org_city: null, org_state: null, duration_start: null, duration_end: null };
      if (updatedUser.org_code_id && orgCodeModel) {
        try {
          const orgCode = await orgCodeModel.getOrgCodeById(updatedUser.org_code_id);
          orgDetails = {
            org_name: orgCode.organization || null,
            org_city: orgCode.city || null,
            org_state: orgCode.state || null,
            duration_start: orgCode.duration_start || null,
            duration_end: orgCode.duration_end || null
          };
        } catch (err) {
          // Non-fatal — org code may have been deleted; leave fields null
        }
      } else {
        orgDetails = {
          org_name: updatedUser.org_name || null,
          org_city: updatedUser.org_city || null,
          org_state: updatedUser.org_state || null,
          duration_start: null,
          duration_end: null
        };
      }

      const userWithPremium = {
        ...filterUserData(updatedUser),
        premium: hasPremiumPairing || !!updatedUser.is_premium,
        ...orgDetails
      };

      res.status(200).json({
        message: 'User updated successfully',
        user: userWithPremium
      });
    } catch (error) {
      if (error.message === 'User not found') {
        return res.status(404).json({ error: error.message });
      } else if (error.message === 'Email already exists') {
        return res.status(409).json({ error: error.message });
      } else if (error.message.includes('Children must be')) {
        return res.status(400).json({ error: error.message });
      } else if (error.message === 'At least one field must be provided for update') {
        // Empty body, or a body with none of the updatable fields.
        return res.status(400).json({ error: error.message });
      } else if (error.message.startsWith('Password')) {
        return res.status(400).json({ error: error.message });
      } else {
        console.error('Error updating user:', error.message);
        return res.status(500).json({ error: 'Failed to update user' });
      }
    }
  });

  return router;
}

module.exports = createUserRoutes; 