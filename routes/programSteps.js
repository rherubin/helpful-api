const express = require('express');
const { createAuthenticateToken } = require('../middleware/auth');

function createProgramStepRoutes(programStepModel, messageModel, programModel, pairingModel, userModel, hopefulPromptService, helpfulPromptService, authService, userModelForOrgCode = null, pushNotificationService = null) {
  const router = express.Router();
  const authenticateToken = createAuthenticateToken(authService);

  // Pick the right prompt service for a user. Hopeful when they have
  // org_code / custom org fields; Helpful (couples EFT/Gottman) otherwise.
  function pickPromptService(customPrompts) {
    return customPrompts ? hopefulPromptService : helpfulPromptService;
  }

  // Fetch org context and custom prompts for a user.
  // Priority: linked admin org code → user's custom org fields → null.
  async function getCustomPrompts(userId) {
    if (!userModelForOrgCode) return null;
    try {
      const orgCode = await userModelForOrgCode.getUserOrgCode(userId);
      if (orgCode) {
        return {
          initialProgramPrompt: orgCode.initial_program_prompt || null,
          nextProgramPrompt: orgCode.next_program_prompt || null,
          therapyResponsePrompt: orgCode.therapy_response_prompt || null,
          organizationName: orgCode.organization || null,
          organizationCity: orgCode.city || null,
          organizationState: orgCode.state || null
        };
      }

      // No linked admin org — fall back to custom org fields on the user record
      const user = await userModelForOrgCode.getUserById(userId);
      if (user && (user.org_name || user.org_city || user.org_state)) {
        return {
          initialProgramPrompt: null,
          nextProgramPrompt: null,
          therapyResponsePrompt: null,
          organizationName: user.org_name || null,
          organizationCity: user.org_city || null,
          organizationState: user.org_state || null
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  // Helper function to check if we should trigger background therapy response
  async function checkAndTriggerTherapyResponse(stepId, currentUserId, push = null, postedContent = null) {
    console.log(`[THERAPY_TRIGGER] Checking therapy response for step ${stepId}, user ${currentUserId}`);

    try {
      // Get the program step to find the program
      const step = await programStepModel.getStepById(stepId);
      const program = await programModel.getProgramById(step.program_id);

      console.log(`[THERAPY_TRIGGER] Step: ${stepId}, Program: ${program.id}, Pairing: ${program.pairing_id}`);

      // Get all messages in this step (needed for welcome message check)
      const messages = await messageModel.getStepMessages(stepId);

      // Filter user messages only
      const userMessages = messages.filter(msg => msg.message_type === 'user_message');
      const latestMessage = messages.length > 0 ? messages[messages.length - 1] : null;

      const currentUserMessages = userMessages.filter(msg => msg.sender_id === currentUserId);
      const hasUserMessageInStep = currentUserMessages.length > 0;
      // Use the current user's latest user message, not messages[last].
      // created_at is second-precision, so a system message written in the
      // same second can sort after the "Hopeful" post and hide the trigger.
      const latestCurrentUserMessage = currentUserMessages[currentUserMessages.length - 1] || null;

      // Prefer the message that was just posted. Two writes in the same
      // DATETIME second can sort in either order, so looking only at
      // "latest" by created_at can miss a "Hopeful"/"Helpful" trigger.
      const triggerText = (typeof postedContent === 'string' && postedContent.trim())
        ? postedContent
        : (latestCurrentUserMessage && latestCurrentUserMessage.content);
      const isChimeInTrigger = typeof triggerText === 'string' &&
        (triggerText.toLowerCase().includes('hopeful') || triggerText.toLowerCase().includes('helpful'));

      if (isChimeInTrigger && hasUserMessageInStep) {
        console.log(`[THERAPY_TRIGGER] Chime-in trigger detected for step ${stepId}, user ${currentUserId}`);

        const currentUser = await userModel.getUserById(currentUserId);
        const currentUserName = currentUser?.user_name;

        if (!currentUserName) {
          console.error(`[THERAPY_TRIGGER] Cannot generate chime-in prompt - user name not set for user ${currentUserId}`);
          return;
        }

        const customPrompts = await getCustomPrompts(currentUserId);
        const service = pickPromptService(customPrompts);
        const chimeInResponse = await service.generateChimeInPrompt(
          currentUserName,
          step.conversation_starter,
          currentUserMessages.map(msg => msg.content),
          customPrompts
        );

        const chimeInMessages = Array.isArray(chimeInResponse) ? chimeInResponse : [chimeInResponse];

        for (const chimeInMessage of chimeInMessages) {
          const content = (chimeInMessage || '')
            .replace(/^\[|\]$/g, '')
            .replace(/\\n/g, ' ')
            .replace(/\.\s*["']+\s*$/, '.')
            .replace(/^["']+/, '')
            .replace(/["']+\.?\s*$/, '')
            .trim();

          const hasActualContent = content.length > 0 && /[a-zA-Z0-9]/.test(content);
          if (hasActualContent) {
            await messageModel.addSystemMessage(stepId, content, {
              type: 'chime_in_prompt',
              triggered_by: 'hopeful_message',
              step_day: step.day,
              step_theme: step.theme
            });
          }
        }

        console.log(`[THERAPY_TRIGGER] Chime-in prompt added to step ${stepId}`);
        return;
      }

      // Only trigger therapy response if program has a pairing
      if (!program.pairing_id) {
        console.log(`[THERAPY_TRIGGER] No pairing_id, skipping therapy response`);
        return;
      }

      // Get the pairing to find both users
      const pairing = await pairingModel.getPairingById(program.pairing_id);
      
      console.log(`[THERAPY_TRIGGER] Pairing status: ${pairing.status}`);

      if (pairing.status !== 'accepted') {
        console.log(`[THERAPY_TRIGGER] Pairing not accepted, skipping`);
        return;
      }

      const user1Id = pairing.user1_id;
      const user2Id = pairing.user2_id;
      const otherUserId = currentUserId === user1Id ? user2Id : user1Id;

      // Check if both users have posted messages
      const user1HasPosted = userMessages.some(msg => msg.sender_id === user1Id);
      const user2HasPosted = userMessages.some(msg => msg.sender_id === user2Id);

      // Check if a therapy response already exists for this step
      const existingTherapyResponse = messages.some(msg =>
        msg.message_type === 'system' &&
        msg.metadata &&
        (typeof msg.metadata === 'string' ?
          msg.metadata.includes('chime_in_response_1') :
          msg.metadata.type === 'chime_in_response_1')
      );

      // Only trigger if both users have posted at least one message AND no therapy response exists yet
      console.log(`[THERAPY_TRIGGER] User1 (${user1Id}) posted: ${user1HasPosted}, User2 (${user2Id}) posted: ${user2HasPosted}, Existing therapy response: ${existingTherapyResponse}`);
      
      if (user1HasPosted && user2HasPosted && !existingTherapyResponse) {
        console.log(`Both users have posted messages in step ${stepId}, triggering therapy response...`);

        // Get user details for context
        const user1 = await userModel.getUserById(user1Id);
        const user2 = await userModel.getUserById(user2Id);

        // Extract user1's messages as an array of content strings
        const user1MessageContents = userMessages
          .filter(msg => msg.sender_id === user1Id)
          .map(msg => msg.content);

        // Extract user2's first message content
        const user2Messages = userMessages.filter(msg => msg.sender_id === user2Id);
        const user2FirstMessage = user2Messages.length > 0 ? user2Messages[0].content : '';

        // Validate that both users have names set before generating therapy response
        const user1Name = user1.user_name;
        const user2Name = user2.user_name;
        
        if (!user1Name || !user2Name) {
          console.error(`[THERAPY_TRIGGER] Cannot generate therapy response - user names not set. User1: ${user1Name || 'not set'}, User2: ${user2Name || 'not set'}`);
          return;
        }

        // Generate therapy response (returns array of messages)
        const customPrompts = await getCustomPrompts(user1Id);
        const service = pickPromptService(customPrompts);
        const therapyResponses = await service.generateCouplesTherapyResponse(
          user1Name,
          user2Name,
          user1MessageContents,
          user2FirstMessage,
          customPrompts
        );

        // Ensure we have an array
        const messages = Array.isArray(therapyResponses) ? therapyResponses : [therapyResponses];

        // Add each therapy response as a separate system message
        for (let i = 0; i < messages.length; i++) {
          const content = messages[i]
            .replace(/^\[|\]$/g, '')        // Remove leading/trailing brackets
            .replace(/\\n/g, ' ')           // Replace escaped newlines with space
            .replace(/\.\s*["']+\s*$/, '.') // Clean up ". patterns
            .replace(/^["']+/, '')          // Remove leading quotes
            .replace(/["']+\.?\s*$/, '')    // Remove trailing quotes and quote-period
            .trim();
          
          // Skip empty messages or messages that are only punctuation/whitespace
          const hasActualContent = content.length > 0 && /[a-zA-Z0-9]/.test(content);
          if (hasActualContent) {
            await messageModel.addSystemMessage(stepId, content, {
              type: 'chime_in_response_1',
              triggered_by: 'both_users_posted',
              step_day: step.day,
              step_theme: step.theme,
              sequence: i + 1,
              total_messages: messages.length
            });
          }
        }

        console.log(`Therapy response added to step ${stepId} (${messages.length} message(s))`);

        // Notify both partners that a new therapy reflection is available (fire-and-forget).
        if (push) {
          push.sendToUsers([user1Id, user2Id], {
            title: 'New reflection ready',
            body: 'Your therapist added a new reflection to your step.',
            data: { kind: 'therapy_response', step_id: stepId }
          }).catch(err => console.warn('[push] therapy_response failed:', err.message));
        }
      } else if (existingTherapyResponse) {
        console.log(`Therapy response already exists for step ${stepId}, skipping duplicate trigger`);
      }
    } catch (error) {
      console.error('Error checking therapy response trigger:', error.message);
    }
  }

  // Get all program steps for a program (organized by days)
  router.get('/programs/:programId/programSteps', authenticateToken, async (req, res) => {
    try {
      const { programId } = req.params;
      const userId = req.user.id;

      // Check if user has access to this program
      const hasAccess = await programStepModel.checkStepAccess(userId, programId);
      if (!hasAccess) {
        return res.status(403).json({ error: 'Not authorized to access this program\'s steps' });
      }

      // Get the program to find the pairing_id
      const program = await programModel.getProgramById(programId);

      // Get all program steps for this program
      const programSteps = await programStepModel.getProgramSteps(programId);
      
      // Format program steps with contribution status
      const formattedSteps = await Promise.all(programSteps.map(async (step) => {
        let contributions = null;
        if (program.pairing_id) {
          contributions = await programStepModel.getStepContributionStatus(step.id, program.pairing_id);
        }
        
        return {
          id: step.id,
          day: step.day,
          theme: step.theme,
          conversation_starter: step.conversation_starter,
          science_behind_it: step.science_behind_it,
          started: step.started,
          contributions,
          created_at: step.created_at,
          updated_at: step.updated_at
        };
      }));
      
      res.status(200).json({
        message: 'Program steps retrieved successfully',
        program_steps: formattedSteps,
        total_steps: formattedSteps.length
      });
    } catch (error) {
      console.error('Error fetching program steps:', error.message);
      return res.status(500).json({ error: 'Failed to fetch program steps' });
    }
  });

  // Get specific program step by ID
  router.get('/programSteps/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      // Get the program step
      const step = await programStepModel.getStepById(id);
      
      // Check if user has access to this program step
      const hasAccess = await programStepModel.checkStepAccess(userId, step.program_id);
      if (!hasAccess) {
        return res.status(403).json({ error: 'Not authorized to access this program step' });
      }

      // Get the program to find the pairing_id
      const program = await programModel.getProgramById(step.program_id);
      
      // Get contribution status if there's a pairing
      let contributions = null;
      if (program.pairing_id) {
        contributions = await programStepModel.getStepContributionStatus(id, program.pairing_id);
      }

      res.status(200).json({
        message: 'Program step retrieved successfully',
        step: {
          ...step,
          contributions
        }
      });
    } catch (error) {
      if (error.message === 'Program step not found') {
        return res.status(404).json({ error: error.message });
      }
      console.error('Error fetching program step:', error.message);
      return res.status(500).json({ error: 'Failed to fetch program step' });
    }
  });

  // Get messages for a specific program step
  router.get('/programSteps/:id/messages', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      // Get the program step to check access
      const step = await programStepModel.getStepById(id);
      
      // Check if user has access to this program step
      const hasAccess = await programStepModel.checkStepAccess(userId, step.program_id);
      if (!hasAccess) {
        return res.status(403).json({ error: 'Not authorized to access this program step' });
      }

      // Get all messages for this step
      const messages = await messageModel.getStepMessages(id);

      res.status(200).json({
        message: 'Messages retrieved successfully',
        step_id: id,
        messages: messages,
        total_messages: messages.length
      });
    } catch (error) {
      if (error.message === 'Program step not found') {
        return res.status(404).json({ error: error.message });
      }
      console.error('Error fetching step messages:', error.message);
      return res.status(500).json({ error: 'Failed to fetch step messages' });
    }
  });

  // Add a message to a program step
  router.post('/programSteps/:id/messages', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { content } = req.body;
      const userId = req.user.id;

      // Non-string content (number, object, array, boolean) has no .trim() and
      // previously threw, returning 500. Reject it with the same 400 as empty content.
      if (typeof content !== 'string' || content.trim() === '') {
        return res.status(400).json({ error: 'Message content is required' });
      }

      // Get the program step to check access
      const step = await programStepModel.getStepById(id);
      
      // Check if user has access to this program step
      const hasAccess = await programStepModel.checkStepAccess(userId, step.program_id);

      if (!hasAccess) {
        return res.status(403).json({ error: 'Not authorized to access this program step' });
      }

      // Mark the step as started (if not already started)
      await programStepModel.markStepAsStarted(id);

      // Record user contribution (idempotent - only first contribution is recorded)
      await programStepModel.recordUserContribution(id, userId);

      // Add the user message
      const message = await messageModel.addUserMessage(id, userId, content.trim());

      // Check and update unlock status for the program
      setTimeout(async () => {
        try {
          await programModel.checkAndUpdateUnlockStatus(step.program_id);
        } catch (unlockError) {
          console.error('Error checking unlock status:', unlockError.message);
        }
      }, 500);

      // Detect whether this is the first message in the first step of the first program
      // so we can add the welcome system message synchronously and return it in the response.
      let systemMessages = [];
      const program = await programModel.getProgramById(step.program_id);

      // Notify the other partner in real-time that a new message was posted (fire-and-forget).
      if (program.pairing_id && pairingModel && pushNotificationService) {
        setImmediate(async () => {
          try {
            const pairing = await pairingModel.getPairingById(program.pairing_id);
            if (pairing && pairing.status === 'accepted') {
              const otherUserId = pairing.user1_id === userId ? pairing.user2_id : pairing.user1_id;
              if (otherUserId) {
                const sender = await userModel.getUserById(userId);
                const senderName = sender?.user_name || 'Your partner';
                const preview = content.length > 100 ? `${content.substring(0, 100)}…` : content;
                await pushNotificationService.sendToUser(otherUserId, {
                  title: `${senderName} shared a reflection`,
                  body: preview,
                  data: { kind: 'step_message', step_id: id, program_id: program.id, step_day: String(step.day) }
                });
              }
            }
          } catch (err) {
            console.warn('[push] step_message notify failed:', err.message);
          }
        });
      }
      const isFirstProgram = !program.previous_program_id;
      const isFirstStep = step.day === 1;

      if (isFirstProgram && isFirstStep) {
        const existingMessages = await messageModel.getStepMessages(id);
        const userMessages = existingMessages.filter(msg => msg.message_type === 'user_message');
        const isFirstMessageInStep = userMessages.length === 1 && userMessages[0].sender_id === userId;

        if (isFirstMessageInStep) {
          const welcomeText = "Tip: If you want Hopeful to offer up a follow-up reflection based on what you’ve written, simply type “Hopeful” into the chat.";
          
          console.log(`First message in first step of first program from user ${userId}, adding welcome system message`);

          await messageModel.addSystemMessage(id, welcomeText, {
            type: 'first_message_welcome',
            triggered_by: 'first_message',
            step_day: step.day,
            step_theme: step.theme
          });

          console.log(`Welcome system message added to step ${id}`);
          systemMessages = [welcomeText];
        }
      }

      // For all other cases (both users posted, hopeful message, etc.) keep the
      // background trigger so the response is never delayed by LLM calls.
      if (systemMessages.length === 0) {
        setImmediate(() => {
          checkAndTriggerTherapyResponse(id, userId, pushNotificationService || null, content.trim());
        });
      }

      res.status(201).json({
        message: 'Message added successfully',
        data: message,
        system_messages: systemMessages
      });
    } catch (error) {
      if (error.message === 'Program step not found') {
        return res.status(404).json({ error: error.message });
      }
      console.error('Error adding message:', error.message);
      return res.status(500).json({ error: 'Failed to add message' });
    }
  });

  // Update a message in a program step
  router.put('/programSteps/:stepId/messages/:messageId', authenticateToken, async (req, res) => {
    try {
      const { stepId, messageId } = req.params;
      const { content } = req.body;
      const userId = req.user.id;

      // Non-string content (number, object, array, boolean) has no .trim() and
      // previously threw, returning 500. Reject it with the same 400 as empty content.
      if (typeof content !== 'string' || content.trim() === '') {
        return res.status(400).json({ error: 'Message content is required' });
      }

      // Get the program step to check access
      const step = await programStepModel.getStepById(stepId);
      
      // Check if user has access to this program step
      const hasAccess = await programStepModel.checkStepAccess(userId, step.program_id);
      if (!hasAccess) {
        return res.status(403).json({ error: 'Not authorized to access this program step' });
      }

      // Get the message to check ownership AND that it belongs to this step.
      // Without the step_id bind, a caller with access to step A could edit their
      // own message that lives on step B (including after losing access to B).
      const message = await messageModel.getMessageById(messageId);
      if (message.step_id !== stepId) {
        return res.status(404).json({ error: 'Message not found' });
      }
      if (message.sender_id !== userId) {
        return res.status(403).json({ error: 'Not authorized to edit this message' });
      }

      // Update the message
      const updatedMessage = await messageModel.updateMessage(messageId, content.trim());

      res.status(200).json({
        message: 'Message updated successfully',
        data: updatedMessage
      });
    } catch (error) {
      if (error.message === 'Program step not found' || error.message === 'Message not found') {
        return res.status(404).json({ error: error.message });
      }
      console.error('Error updating message:', error.message);
      return res.status(500).json({ error: 'Failed to update message' });
    }
  });

  return router;
}

module.exports = createProgramStepRoutes;