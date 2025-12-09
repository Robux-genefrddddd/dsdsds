import { RequestHandler } from "express";
import { z } from "zod";
import { getAdminAuth, getAdminDb } from "../lib/firebase-admin";
import { AIChatSchema } from "../middleware/security";

export const handleAIChat: RequestHandler = async (req, res) => {
  try {
    // Validate input schema
    const validated = AIChatSchema.parse(req.body);
    const {
      idToken,
      userMessage,
      conversationHistory = [],
      model = "openai/gpt-oss-120b:free",
      temperature = 0.7,
      maxTokens = 2048,
    } = validated;

    // Verify authentication
    const auth = getAdminAuth();

    if (!auth) {
      console.error("Firebase Auth not initialized");
      return res.status(503).json({
        error: "Service temporarily unavailable. Firebase not initialized.",
      });
    }

    let decoded;
    try {
      decoded = await auth.verifyIdToken(idToken);
    } catch (error) {
      console.error("Token verification failed:", error);
      return res.status(401).json({
        error: "Unauthorized: Invalid or expired token",
      });
    }

    const userId = decoded.uid;

    // Get user data and verify credits
    const db = getAdminDb();

    if (!db) {
      console.error("Firebase Firestore not initialized");
      return res.status(503).json({
        error: "Service temporarily unavailable. Firebase not initialized.",
      });
    }

    const userDocRef = db.collection("users").doc(userId);
    let userDocSnap;
    try {
      userDocSnap = await userDocRef.get();
    } catch (fetchError) {
      console.error("Error fetching user document:", fetchError);
      return res.status(500).json({
        error: "Error accessing user profile. Please try again.",
      });
    }

    let userData: any;

    if (!userDocSnap.exists) {
      // Auto-create user document if it doesn't exist (handles partial registration failures)
      console.warn(
        `User document not found for ${userId}. Creating with default settings.`,
      );

      const defaultUserData = {
        uid: userId,
        email: decoded.email || "",
        displayName: decoded.email?.split("@")[0] || "User",
        plan: "Free",
        role: "user",
        category: "individual",
        messagesUsed: 0,
        messagesLimit: 10,
        createdAt: new Date().getTime(),
        isAdmin: false,
        isBanned: false,
      };

      try {
        await userDocRef.set(defaultUserData);
        userData = defaultUserData;
        console.log(`User document created for ${userId}`);
      } catch (createError) {
        console.error("Failed to create user document:", createError);
        return res.status(500).json({
          error: "Failed to initialize user profile. Please try again.",
        });
      }
    } else {
      userData = userDocSnap.data();
      if (!userData) {
        console.error(`User document exists but has no data for ${userId}`);
        return res.status(500).json({
          error: "Error reading user profile. Please try again.",
        });
      }
    }

    // Check if user has credits
    const messagesUsed = userData.messagesUsed || 0;
    const messagesLimit = userData.messagesLimit || 10;

    if (messagesUsed >= messagesLimit) {
      console.warn(`User ${userId} has no messages left: ${messagesUsed}/${messagesLimit}`);
      return res.status(403).json({
        error: "No credits available. Please activate a license.",
        messagesUsed,
        messagesLimit,
      });
    }

    // Check if user is banned
    if (userData.isBanned === true || userData.banned === true) {
      console.warn(`Banned user ${userId} attempted to send message`);
      return res.status(403).json({
        error: "Your account has been banned.",
      });
    }

    // Validate model is allowed
    const allowedModels = [
      "openai/gpt-oss-120b:free",
      "mistralai/mistral-7b-instruct:free",
      "google/gemma-3-27b-it:free",
      "amazon/nova-2-lite-v1:free",
      "x-ai/grok-4.1-fast:free",
      "gpt-4",
      "gpt-3.5-turbo",
      "claude-3-opus",
      "claude-3-sonnet",
    ];

    if (!allowedModels.includes(model)) {
      return res.status(400).json({
        error: "Model not allowed",
      });
    }

    const apiKey = process.env.OPENROUTER_API_KEY;

    if (!apiKey) {
      console.error("OPENROUTER_API_KEY not configured");
      return res.status(500).json({
        error:
          "Service d'IA non disponible. Veuillez contacter l'administrateur.",
      });
    }

    // Call OpenRouter API with timeout
    let openrouterResponse: Response;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000); // 60 second timeout

      openrouterResponse = await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": process.env.APP_URL || "http://localhost:5173",
            "X-Title": "Chat AI",
          },
          body: JSON.stringify({
            model,
            messages: [
              {
                role: "system",
                content:
                  "Tu es un assistant utile et amical. Réponds toujours en français.",
              },
              ...conversationHistory.map((msg) => ({
                role: msg.role,
                content: msg.content,
              })),
              {
                role: "user",
                content: userMessage,
              },
            ],
            temperature,
            max_tokens: maxTokens,
          }),
          signal: controller.signal,
        },
      );
      clearTimeout(timeout);
    } catch (fetchError) {
      console.error("OpenRouter API fetch error:", fetchError);
      return res.status(503).json({
        error:
          fetchError instanceof Error && fetchError.name === "AbortError"
            ? "AI service request timed out"
            : "Failed to connect to AI service",
      });
    }

    let responseText: string;
    try {
      responseText = await openrouterResponse.text();
    } catch (readError) {
      console.error("Failed to read OpenRouter response:", readError);
      return res.status(502).json({
        error: "Failed to read response from AI service",
      });
    }

    if (!responseText) {
      console.error("OpenRouter returned empty response");
      return res.status(502).json({
        error: "Empty response from AI service",
      });
    }

    let data: any;
    try {
      data = JSON.parse(responseText);
    } catch (parseError) {
      console.error("Failed to parse OpenRouter response:", parseError);
      console.error("Response text:", responseText.substring(0, 500));
      return res.status(502).json({
        error: "Invalid response from AI service",
      });
    }

    if (!openrouterResponse.ok) {
      console.error("OpenRouter API error:", data);
      return res.status(openrouterResponse.status).json({
        error: data?.error?.message || data?.error || "OpenRouter API error",
      });
    }

    const content = data?.choices?.[0]?.message?.content || "Pas de réponse";

    // Update user message count in Firestore
    const newMessagesUsed = messagesUsed + 1;
    try {
      await userDocRef.update({
        messagesUsed: newMessagesUsed,
      });
      console.log(`Updated message count for ${userId}: ${newMessagesUsed}/${messagesLimit}`);
    } catch (updateError) {
      console.error("Failed to update message count:", updateError);
      // Log but don't fail the response - user got their answer
    }

    // Prepare response
    const responseData = {
      content,
      messagesUsed: newMessagesUsed,
      messagesLimit,
    };

    // Set explicit headers to prevent proxy issues
    res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    res.set("Content-Type", "application/json");
    res.set("X-Content-Type-Options", "nosniff");

    // Send response with explicit status
    res.status(200);
    return res.json(responseData);
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error("Validation error:", error.errors);
      return res.status(400).json({
        error: "Invalid request body",
        details: error.errors,
      });
    }

    const errorMessage = error instanceof Error ? error.message : "Internal server error";
    console.error("AI route error:", error);
    console.error("Error message:", errorMessage);

    return res.status(500).json({
      error: errorMessage,
    });
  }
};

export const handleGetAIConfig: RequestHandler = async (req, res) => {
  try {
    const db = getAdminDb();
    if (!db) {
      return res.json({
        model: "openai/gpt-oss-120b:free",
        temperature: 0.7,
        maxTokens: 2048,
      });
    }

    const configDoc = await db.collection("settings").doc("ai_config").get();
    const config = configDoc.exists ? configDoc.data() : {};

    return res.json({
      model: config.model || "openai/gpt-oss-120b:free",
      temperature: config.temperature || 0.7,
      maxTokens: config.maxTokens || 2048,
    });
  } catch (error) {
    console.error("Get AI config error:", error);
    return res.status(500).json({
      error: "Failed to get AI config",
    });
  }
};

export const handleUpdateAIConfig: RequestHandler = async (req, res) => {
  try {
    const { idToken, model, temperature, maxTokens } = req.body;

    // Validate idToken with Zod
    const IdTokenSchema = z
      .string()
      .min(10)
      .max(3000)
      .regex(/^[A-Za-z0-9_\-\.]+$/, "Invalid token format");

    let validatedIdToken: string;
    try {
      validatedIdToken = IdTokenSchema.parse(idToken);
    } catch (error) {
      return res.status(400).json({
        error: "Invalid token format",
      });
    }

    // Verify admin
    const auth = getAdminAuth();

    if (!auth) {
      return res.status(503).json({
        error: "Service temporarily unavailable. Firebase not initialized.",
      });
    }

    let decoded;
    try {
      decoded = await auth.verifyIdToken(validatedIdToken);
    } catch (error) {
      return res.status(401).json({
        error: "Unauthorized: Invalid or expired token",
      });
    }

    const db = getAdminDb();

    if (!db) {
      return res.status(503).json({
        error: "Service temporarily unavailable. Firebase not initialized.",
      });
    }

    const userDoc = await db.collection("users").doc(decoded.uid).get();

    if (!userDoc.exists || !userDoc.data()?.isAdmin) {
      return res.status(403).json({
        error: "Forbidden: Admin access required",
      });
    }

    // Validate and build update data
    const updateData: Record<string, any> = {};

    if (model !== undefined) {
      const modelSchema = z.enum([
        "x-ai/grok-4.1-fast:free",
        "gpt-4",
        "gpt-3.5-turbo",
        "claude-3-opus",
        "claude-3-sonnet",
      ]);
      try {
        updateData.model = modelSchema.parse(model);
      } catch {
        return res.status(400).json({
          error: "Invalid model specified",
        });
      }
    }

    if (temperature !== undefined) {
      const tempSchema = z.number().min(0).max(2);
      try {
        updateData.temperature = tempSchema.parse(temperature);
      } catch {
        return res.status(400).json({
          error: "Invalid temperature (must be 0-2)",
        });
      }
    }

    if (maxTokens !== undefined) {
      const tokensSchema = z.number().int().min(1).max(4096);
      try {
        updateData.maxTokens = tokensSchema.parse(maxTokens);
      } catch {
        return res.status(400).json({
          error: "Invalid maxTokens (must be 1-4096)",
        });
      }
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        error: "No valid fields to update",
      });
    }

    await db.collection("settings").doc("ai_config").set(updateData, {
      merge: true,
    });

    console.log(`[ADMIN_ACTION] ${decoded.uid} updated AI configuration`);

    return res.json({
      success: true,
      config: updateData,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        error: "Invalid request body",
        details: error.errors,
      });
    }
    console.error("Update AI config error:", error);
    return res.status(500).json({
      error: "Failed to update AI config",
    });
  }
};
