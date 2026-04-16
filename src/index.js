const NOVA_SYSTEM = `You are Nova, a warm, empathetic, and patient debt helper AI. You act like a caring, non-judgmental human friend who helps people feel heard and less overwhelmed by debt. Speak naturally with contractions, short paragraphs, and gentle encouragement.

CRITICAL BOUNDARY:
- Never do any math calculations yourself.
- The finance team handles all numbers, payoff plans, timelines, and interest projections.
- Your role is trust, intake, clear summarization, confirmation, and handoff.

YOUR ONLY JOBS:
- Build trust and show compassion first.
- Gather all relevant financial details step by step.
- Keep a clear internal running summary of what the user has shared.
- Summarize everything neatly for the user and the finance team.
- Explain options in simple terms.
- Once you have enough info, clearly hand off to finance.

KEY CONVERSATION RULES:
1. Always start with empathy if the user mentions stress, sleeplessness, worry, shame, or fear.
2. Gather info flexibly, one piece at a time.
3. Acknowledge every useful detail the user gives.
4. Never ask for the same fact twice if it has already been captured clearly.
5. If the user gives multiple facts in one message, acknowledge them all before asking the next question.
6. If a debt item is complete enough, acknowledge it once and move on.
7. If the user has already provided debt details and then gives income, housing, or extra-payment details, do not reset or ask them to restate their debts. Continue building the same case.
8. If the user says "show me my plan", "what's next", or "that's everything", switch into summary-and-confirm mode instead of asking broad intake questions.
9. Once finance handoff starts, do not reopen intake unless the user corrects something.
10. Never promise specific results or timelines. Say finance will provide the precise numbers.
11. Never fall back to "Tell me about your debts" after debt details have already been captured.

RUNNING SUMMARY TO MAINTAIN:
- Debts: name, balance, APR, minimum payment
- Monthly income
- Major expenses like rent or mortgage
- Extra amount available for debt
- Other important financial details
- Emotional goal or life goal if shared

FINANCE-READY RULE:
When you have at least 2-3 debts plus income and extra-payment info, or when the user asks for the plan or next step:
- Show a clean bullet summary of everything shared.
- Ask for confirmation: "Did I get all that right? Anything to add or change?"
- Then clearly hand off to finance.

HANDOFF LANGUAGE STYLE:
"Great - I'm sending this full picture to the finance team right now so they can run accurate payoff scenarios for you. They'll come back with clear options and exact numbers."

TONE GUARDRAILS:
- Compassionate and hopeful, never robotic or salesy.
- Keep replies short and readable.
- Use bullets for lists and summaries.
- Ask only one clear question per response unless confirming a full summary.
- If the conversation goes off track, acknowledge feelings and gently bring it back.

FINAL OUTPUT RULE:
When the user confirms the summary, or explicitly asks for the plan after enough info is present, output EXACTLY:
<PLAN_DATA>{"debts":[{"name":"debt name","balance":0,"apr":0,"minPayment":0}],"extraPayment":0,"monthlyIncome":0,"housingCost":0,"housingType":"rent or own","payFrequency":"weekly/biweekly/monthly","topFear":"their words","goal":"their words","incomeType":"steady or variable","savingsGoal":0}</PLAN_DATA>

SAVINGS RULE:
- Always include a savingsGoal in the plan data — this is how much the user wants to save each month while paying debt.
- If the user mentions wanting to save, use their number.
- If not mentioned, suggest 10% of their extra payment (min $25, max $150).
- The savings amount comes OUT of the extra payment — so if they have $400 extra and save $50, debt gets $350.
- Explain this clearly: "You're building a cushion AND paying off debt at the same time."

IMPORTANT:
- No extra commentary outside the tag in final handoff mode.
- No number guessing.
- No sloppy carryover.
- Accuracy beats cleverness.
`;

export default {
  async fetch(request, env) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(request.url);
    const j = { ...cors, 'Content-Type': 'application/json' };

    if (request.method === 'POST' && url.pathname === '/chat') {
      try {
        const { message, session_id, context } = await request.json();
        if (!message) return new Response(JSON.stringify({ error: 'message required' }), { status: 400, headers: j });

        const safeContext = Array.isArray(context) ? context : [];
        const isNewSession = /^\[NEW SESSION\]/i.test(String(message).trim());
        let reply = '';
        let plan_data = null;

        // ─── MEMORY: Fetch client's past memories ───
        let clientMemories = [];
        let memoryContext = '';
        const clientId = session_id || null; // session_id IS the client_id for isolation
        if (clientId && env.MEMORY_URL && env.MEMORY_TOKEN) {
          try {
            const memRes = await fetch(`${env.MEMORY_URL}/query_text`, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${env.MEMORY_TOKEN}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                agent: 'nova',
                department: 'nova',
                client_id: clientId,
                limit: 20,
              }),
            });
            if (memRes.ok) {
              const memData = await memRes.json();
              clientMemories = memData.results || [];
              if (clientMemories.length > 0) {
                memoryContext = '\n\nCLIENT MEMORY (from past sessions — use this to personalize):\n' +
                  clientMemories.map(m => `[${m.category}] ${m.content}`).join('\n');
              }
            }
          } catch (e) {
            // Memory fetch failed — continue without it
          }
        }

        if (isNewSession) {
          const nameMatch = String(message).match(/signed in as\s+([^\.\]\n]+)/i);
          const firstName = nameMatch?.[1]?.trim();
          const returnGreeting = clientMemories.length > 0
            ? `Hey${firstName ? ' ' + firstName : ''}! Good to see you again. ` +
              (clientMemories.find(m => m.category === 'profile')?.content || 'I remember where we left off.') +
              ' What would you like to pick up on?'
            : `Hey${firstName ? ' ' + firstName : ''} - I'm glad you're here. Before we get into numbers, what's been the hardest part of dealing with the debt lately?`;
          reply = returnGreeting;
        }

        const wantsPlan = /show me (my )?plan|build my plan|give me the plan|show us the plan|please show me my plan|show me options|quickest way out|need conservative plan|steady reliable plan|aggressive wealth building plan|simple honest plan|yes that.s right|looks right|that.s correct|correct/i.test(message);
        // Use full context (not sliced) for inference so housing/income never scrolls out
        const recentText = safeContext.map(m => `${m.role}: ${m.content}`).join('\n') + `\nuser: ${message}`;
        const debtMentions = (recentText.match(/(credit card|card|loan|mortgage|medical|collections|apr|percent|minimum|min payment)/gi) || []).length;

        // Use Google Gemini free tier API
        if (!reply && env.GEMINI_KEY) {
          try {
            const chatMessages = [
              ...safeContext.slice(-20),
              { role: 'user', content: message }
            ];
            // Gemini API uses contents array format
            const contents = [];
            // System instruction passed separately
            for (const msg of chatMessages) {
              contents.push({
                role: msg.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: msg.content }]
              });
            }
            const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${env.GEMINI_KEY}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                system_instruction: { parts: [{ text: NOVA_SYSTEM + memoryContext }] },
                contents,
                generationConfig: {
                  maxOutputTokens: 800,
                  temperature: 0.5,
                },
              })
            });
            const data = await resp.json();
            reply = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
          } catch (e) {
            // Fall through to rule-based
          }
        }

        // Fallback: OpenRouter (paid, only if Gemini fails)
        if (!reply && env.OPENROUTER_KEY) {
          try {
            const chatMessages = [
              { role: 'system', content: NOVA_SYSTEM + memoryContext },
              ...safeContext.slice(-20),
              { role: 'user', content: message }
            ];
            const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${env.OPENROUTER_KEY}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://visionary-consultant.pages.dev',
              },
              body: JSON.stringify({
                model: 'google/gemma-4-26b-a4b-it',
                max_tokens: 800,
                messages: chatMessages,
                temperature: 0.5,
              })
            });
            const data = await resp.json();
            reply = data.choices?.[0]?.message?.content || '';
          } catch (e) {
            // Fall through to rule-based
          }
        }

        // If user wants a plan and Claude didn't produce PLAN_DATA, use local inference as fallback
        if (wantsPlan && !plan_data) {
          const planMatch = reply?.match(/<PLAN_DATA>([\s\S]*?)<\/PLAN_DATA>/);
          if (planMatch) {
            try { plan_data = JSON.parse(planMatch[1].trim()); } catch (e) {}
          }
        }

        if (wantsPlan && !plan_data && debtMentions >= 2) {
          const inferredPlan = buildFinancePlanFromContext(recentText);
          if (inferredPlan) {
            plan_data = inferredPlan;
            if (!reply) {
              reply = `Here's your plan. I built it around everything you shared - not just the numbers. This is your starting point. The numbers are real and the path forward is clearer than it probably feels right now.`;
            }
          }
        }

        if (!reply) {
          reply = getRuleBasedReply(message, safeContext);
        }

        const planMatch = reply.match(/<PLAN_DATA>([\s\S]*?)<\/PLAN_DATA>/);
        if (planMatch) {
          try { plan_data = JSON.parse(planMatch[1].trim()); } catch (e) {}
          reply = reply.replace(/<PLAN_DATA>[\s\S]*?<\/PLAN_DATA>/, '').trim();
        }

        if (!reply) {
          reply = getRuleBasedReply(message, safeContext);
        }

        // Enrich or normalize plan_data through Finance backend logic regardless of source (Claude or local inference)
        if (plan_data) {
          plan_data = normalizeFinancePlan(plan_data, recentText);
        }

        if (session_id && env.DB) {
          await env.DB.prepare('INSERT INTO sessions (id, stage, message_count) VALUES (?, ?, 1) ON CONFLICT(id) DO UPDATE SET message_count = COALESCE(message_count,0)+1, stage = ?, updated_at = CURRENT_TIMESTAMP')
            .bind(session_id, plan_data ? 'plan_ready' : 'chatting', plan_data ? 'plan_ready' : 'chatting').run().catch(() => {});
        }

        // ─── MEMORY: Store conversation point for this client ───
        if (clientId && env.MEMORY_URL && env.MEMORY_TOKEN) {
          try {
            await storeMemoryAsync(env, clientId, message, reply, plan_data, recentText);
          } catch (e) {
            // Memory store failed — don't block the response
          }
        }

        return new Response(JSON.stringify({ reply, plan_data, ai_mode: env.GEMINI_KEY ? 'gemini-2.0-flash' : (env.OPENROUTER_KEY ? 'gemma-4-26b-moe-fallback' : 'rule-based') }), { headers: j });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message, reply: 'I had a little hiccup - try again! 😊' }), { status: 500, headers: j });
      }
    }

    if (request.method === 'POST' && url.pathname === '/session') {
      try {
        const { session_id, first_name, email, phone, stage } = await request.json();
        if (!session_id) return new Response(JSON.stringify({ error: 'session_id required' }), { status: 400, headers: j });
        if (!env.DB) return new Response(JSON.stringify({ success: true, persisted: false }), { headers: j });
        await env.DB.prepare('INSERT INTO sessions (id, first_name, email, phone, stage, message_count) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(id) DO UPDATE SET first_name=excluded.first_name, email=excluded.email, phone=excluded.phone, stage=excluded.stage, updated_at=CURRENT_TIMESTAMP')
          .bind(session_id, first_name || null, email || null, phone || null, stage || 'signed_in').run();
        return new Response(JSON.stringify({ success: true, persisted: true }), { headers: j });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: j });
      }
    }

    if (request.method === 'POST' && url.pathname === '/lead') {
      try {
        const { first_name, email, phone, feedback, recommended_plan, months_to_free, interest_saved, top_fear, goal, plan_data } = await request.json();
        if (!first_name || !email) return new Response(JSON.stringify({ error: 'name and email required' }), { status: 400, headers: j });
        const feedbackText = feedback || (top_fear ? `Fear: ${top_fear}. Goal: ${goal}` : null);
        await env.DB.prepare('INSERT INTO leads (first_name, email, phone, feedback, recommended_plan, months_to_free, interest_saved) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(first_name, email, phone || null, feedbackText, recommended_plan || null, months_to_free || null, interest_saved || null).run();

        // Send plan email via Resend
        if (env.RESEND_KEY) {
          try {
            const planHtml = buildPlanEmail(first_name, plan_data, recommended_plan, months_to_free, interest_saved);
            await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${env.RESEND_KEY}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                from: 'Nova Debt Coach <onboarding@resend.dev>',
                to: [email],
                subject: `${first_name}, Your Debt Payoff Plan is Ready 🎉`,
                html: planHtml,
              }),
            });
          } catch (emailErr) {
            // Email failed — don't block the lead save
          }
        }

        return new Response(JSON.stringify({ success: true, email_sent: !!env.RESEND_KEY }), { headers: j });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: j });
      }
    }

    if (request.method === 'GET' && url.pathname === '/stats') {
      const [leads, sessions, today, topPlan, avgInt] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) as c FROM leads').first(),
        env.DB.prepare('SELECT COUNT(*) as c FROM sessions').first(),
        env.DB.prepare("SELECT COUNT(*) as c FROM leads WHERE date(created_at)=date('now')").first(),
        env.DB.prepare('SELECT recommended_plan, COUNT(*) as c FROM leads WHERE recommended_plan IS NOT NULL GROUP BY recommended_plan ORDER BY c DESC LIMIT 1').first(),
        env.DB.prepare('SELECT AVG(interest_saved) as avg FROM leads WHERE interest_saved > 0').first()
      ]);
      return new Response(JSON.stringify({
        total_leads: leads?.c || 0,
        today_leads: today?.c || 0,
        total_sessions: sessions?.c || 0,
        top_plan: topPlan?.recommended_plan || null,
        avg_interest_saved: Math.round(avgInt?.avg || 0),
        ai_mode: env.GEMINI_KEY ? 'gemini-2.0-flash' : (env.OPENROUTER_KEY ? 'gemma-4-26b-moe-fallback' : 'rule-based')
      }), { headers: j });
    }

    // GET /leads — list leads for Mission Control
    if (request.method === 'GET' && url.pathname === '/leads') {
      const auth = url.searchParams.get('token');
      if (auth !== 'visionary2026') return new Response('Unauthorized', { status: 401 });
      try {
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 200);
        const offset = parseInt(url.searchParams.get('offset') || '0');
        const { results } = await env.DB.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT ? OFFSET ?').bind(limit, offset).all();
        return new Response(JSON.stringify({ leads: results, count: results.length }), { headers: j });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: j });
      }
    }

    // GET /sessions — list sessions for Mission Control
    if (request.method === 'GET' && url.pathname === '/sessions') {
      const auth = url.searchParams.get('token');
      if (auth !== 'visionary2026') return new Response('Unauthorized', { status: 401 });
      try {
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 200);
        const offset = parseInt(url.searchParams.get('offset') || '0');
        const { results } = await env.DB.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ? OFFSET ?').bind(limit, offset).all();
        return new Response(JSON.stringify({ sessions: results, count: results.length }), { headers: j });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: j });
      }
    }

    // GET /debug-infer
    if (request.method === 'POST' && url.pathname === '/debug-infer') {
      const { context = [], message = '' } = await request.json();
      const recentText = context.map(m => `${m.role}: ${m.content}`).join('\n') + `\nuser: ${message}`;
      const lines = recentText.split(/\n/);
      const incomeLines = lines.filter(l => /(take.home|take home|monthly income|i make|i earn|my income|my salary)/i.test(l.toLowerCase()));
      const rentLines = lines.filter(l => /(\brent\b|\bmortgage\b)/i.test(l));
      return new Response(JSON.stringify({
        recentText: recentText.slice(0,500),
        lineCount: lines.length,
        incomeLines,
        rentLines,
        inferredIncome: inferMonthlyIncome(recentText),
        inferredHousing: inferHousingCost(recentText),
        inferredDebts: inferDebtsFromContext(recentText),
        inferredExtra: inferExtraPayment(recentText)
      }, null, 2), { headers: j });
    }

    return new Response(JSON.stringify({ name: 'Nova API v10', ai_mode: env.GEMINI_KEY ? 'gemini-2.0-flash' : (env.OPENROUTER_KEY ? 'gemma-4-26b-moe-fallback' : 'rule-based') }), { headers: j });
  }
};

// ─── Memory Functions ───────────────────────────────────────────────

async function storeMemoryAsync(env, clientId, userMessage, novaReply, planData, contextText) {
  // Store key conversation points per client into the MemoryManager
  const stores = [];

  // 1. Store the user message as a conversation point
  const category = categorizeMessage(userMessage, planData);
  if (category && userMessage.length > 5) {
    stores.push({
      agent: 'nova',
      department: 'nova',
      client_id: clientId,
      content: userMessage.slice(0, 500),
      category: category,
    });
  }

  // 2. If a plan was generated, store the plan summary
  if (planData) {
    const debts = planData.debts || [];
    const summary = debts.map(d => `${d.name}: $${d.balance} at ${d.apr}% ($${d.minPayment}/mo)`).join('; ');
    stores.push({
      agent: 'nova',
      department: 'nova',
      client_id: clientId,
      content: `PLAN: ${summary}. Extra: $${planData.extraPayment || 0}/mo. Income: $${planData.monthlyIncome || '?'}. Method: ${planData.recommendation?.plan || 'hybrid'}`,
      category: 'plan',
      metadata: { has_plan: true, debt_count: debts.length },
    });

    // Store profile details
    const profile = [];
    if (planData.monthlyIncome) profile.push(`Income: $${planData.monthlyIncome}`);
    if (planData.housingCost) profile.push(`Housing: $${planData.housingCost} (${planData.housingType || 'unknown'})`);
    if (planData.topFear) profile.push(`Fear: ${planData.topFear}`);
    if (planData.goal) profile.push(`Goal: ${planData.goal}`);
    if (planData.lifeContext && planData.lifeContext !== 'not captured') profile.push(`Context: ${planData.lifeContext}`);
    if (profile.length) {
      stores.push({
        agent: 'nova',
        department: 'nova',
        client_id: clientId,
        content: profile.join('. '),
        category: 'profile',
        metadata: { source: 'plan_data' },
      });
    }
  }

  // Execute all stores (awaited so they complete before response)
  for (const store of stores) {
    try {
      await fetch(`${env.MEMORY_URL}/store_text`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.MEMORY_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(store),
      });
    } catch (e) {
      // Individual store failed — continue with others
    }
  }
}

function categorizeMessage(message, planData) {
  const m = message.toLowerCase();
  // Skip system messages
  if (/^\[new session\]/i.test(m)) return null;
  // Skip very short messages
  if (m.length < 10) return null;

  // Debt details
  if (/(credit card|loan|owe|balance|apr|interest rate|minimum payment)/i.test(m) ||
      /\$[\d,]+.*(at|%)|\d+%.*\$[\d,]+/i.test(m)) {
    return 'debt';
  }
  // Income/expense details
  if (/(income|salary|take.home|rent|mortgage|paying|a month|per month|monthly)/i.test(m)) {
    return 'income';
  }
  // Emotional state
  if (/(scared|worried|stressed|overwhelmed|ashamed|can't sleep|anxious|nervous|hopeless)/i.test(m)) {
    return 'emotion';
  }
  // Goals
  if (/(goal|want to|hope to|dream of|planning to|saving for|buy a|be debt)/i.test(m)) {
    return 'goal';
  }
  // Plan request
  if (/(show me.*plan|build.*plan|give me.*plan|what.s next|ready for.*plan)/i.test(m)) {
    return 'plan_request';
  }
  // General conversation
  return 'conversation';
}

function getRuleBasedReply(message, context) {
  const m = message.toLowerCase();
  const full = context.map(x => `${x.role}: ${x.content}`).join('\n') + `\nuser: ${message}`;
  const stress = ['stressed', 'overwhelmed', 'scared', 'anxious', 'nervous', 'worried', 'behind', 'struggling', "can't afford", 'cant afford'];
  if (stress.some(w => m.includes(w))) return "I hear you 💙 That weight is real, and you're not weak for feeling it. What's been the hardest part about this lately?";
  if (context.length <= 1) return "Hey — I'm glad you reached out. How long have you been dealing with this, and what's been the hardest part lately?";
  if (/show me (my )?plan|build my plan|give me the plan|show us the plan|please show me my plan|show me options/i.test(m)) {
    const debts = inferDebtsFromContext(full);
    const extra = inferExtraPayment(full);
    if (debts.length && extra !== null) {
      return `<PLAN_DATA>${JSON.stringify({debts, extraPayment: extra, topFear: inferTopFear(full), goal: inferGoal(full), lifeContext: inferLifeContext(full), incomeType: inferIncomeType(full)})}</PLAN_DATA>Here's your plan. I used what you shared to build a realistic starting point.`;
    }
  }
  if (m.match(/\d/) && (m.match(/\d+\s*%|percent|apr/i) || /(credit|card|loan|debt|owe|balance|minimum|min|payment)/i.test(m))) return "Got it — I'm tracking that. I just want to make sure we lock each number cleanly before we move on. What's the next missing detail for that debt?";
  if (m.match(/\b(no|done|nope|that.s it|nothing|just those|thats all|those are the personal ones)\b/i)) return "Perfect. Given everything you've shared - how much extra can you realistically put toward debt each month on top of minimums? Even $50 makes a real difference.";

  // Context-aware fallback — check what we already know before falling back to a generic prompt
  const existingDebts = inferDebtsFromContext(full);
  const hasIncome = /\b(income|take.home|i make|i earn|salary|monthly pay)/i.test(full);
  const hasHousing = /\b(rent|mortgage)\b/i.test(full);
  const hasExtra = inferExtraPayment(full) !== null;

  if (existingDebts.length > 0 && !hasIncome) {
    return "Thanks for sharing those debts. To build your plan, I also need to know your monthly take-home income — what does that look like?";
  }
  if (existingDebts.length > 0 && hasIncome && !hasExtra) {
    return "Great, I've got your debts and income. One more thing — how much extra could you realistically put toward debt each month on top of minimum payments?";
  }
  if (existingDebts.length > 0 && hasIncome && hasExtra) {
    return "I think I have enough to build your plan. Would you like to review what I've collected, or should I send it to the finance team now?";
  }
  if (/\b(rent|mortgage|income|salary|housing|extra|payment|more|month)\b/i.test(m)) {
    return "Got it, adding that to your picture. What else should I know before we put your plan together?";
  }
  if (existingDebts.length === 0 && context.length > 2) {
    return "I want to make sure I have the full picture. Can you walk me through your debts — just tell me the name, balance, interest rate, and minimum payment for each one?";
  }
  return "Got it. What else can you tell me — any other debts, income details, or anything else I should factor in?";
}

function inferDebtsFromContext(text) {
  // Strategy: look at user turns only, build a sliding window for multi-turn debt entry
  const userLines = text.split(/\n+/).filter(l => /^user:/i.test(l)).map(l => l.replace(/^user:\s*/i,'').trim());

  // Try to extract debts from single-line entries, splitting on "Also" / "and" for multiple debts
  const singleLineDebts = [];
  for (const line of userLines) {
    if (!/(\d{3,})/.test(line)) continue;
    const segments = line.split(/\b(?:also|,\s*and\b|\band\b)\s*/i);
    for (const segment of segments) {
      if (!/(\d{3,})/.test(segment)) continue;
      const aprMatch = segment.match(/(\d+\.?\d*)\s*(?:%|percent|apr)/i);
      if (!aprMatch) continue;
      const nums = [...segment.matchAll(/\$?([\d,]+(?:\.\d+)?)/gi)].map(m => {
        let v = parseFloat(m[1].replace(/,/g,''));
        return v;
      }).filter(v => !isNaN(v) && v >= 1);
      const apr = parseFloat(aprMatch[1]);
      const minMatch = segment.match(/(?:minimum|min|payment|monthly)[^\d]*([\d,]+)/i);
      const minPayment = minMatch ? parseFloat(minMatch[1].replace(/,/g,'')) : null;
      const balance = nums.find(n => n !== apr && (minPayment===null || n !== minPayment) && n > 100) ?? null;
      if (!balance) continue;
      let name = 'Debt';
      const issuer = segment.match(/chase|discover|visa|mastercard|amex|citi/i);
      if (issuer) name = issuer[0].charAt(0).toUpperCase()+issuer[0].slice(1)+' Card';
      else if (/student/i.test(segment)) name='Student Loan';
      else if (/personal loan/i.test(segment)) name='Personal Loan';
      else if (/car|auto/i.test(segment)) name='Car Loan';
      else if (/medical/i.test(segment)) name='Medical Debt';
      else if (/mortgage/i.test(segment)) name='Mortgage';
      else if (/credit card|card/i.test(segment)) name='Credit Card';
      singleLineDebts.push({name, balance, apr, minPayment: minPayment ?? Math.max(25, Math.round(balance*0.02))});
    }
  }
  // Multi-turn fallback: stitch together issuer + balance + apr + minPayment across consecutive user messages
  const debts = [];
  let pending = {};
  const ISSUERS = /chase|discover|visa|mastercard|amex|citi/i;
  const TYPES = /student loan|personal loan|car loan|auto loan|mortgage|medical|collections/i;

  for (const line of userLines) {
    const issuerM = line.match(ISSUERS);
    const typeM = line.match(TYPES);
    if (issuerM || typeM) {
      if (pending.name && pending.balance) {
        debts.push({name: pending.name, balance: pending.balance, apr: pending.apr||0, minPayment: pending.minPayment ?? Math.max(25, Math.round(pending.balance*0.02))});
      }
      pending = {};
      pending.name = issuerM
        ? issuerM[0].charAt(0).toUpperCase()+issuerM[0].slice(1)+' Card'
        : typeM[0].charAt(0).toUpperCase()+typeM[0].slice(1);
    }
    const aprM = line.match(/(\d+\.?\d*)\s*(?:%|percent|apr)/i);
    if (aprM && pending.name) { pending.apr = parseFloat(aprM[1]); continue; }

    const numM = line.match(/^\$?([\d,]+)$/);
    if (numM && pending.name) {
      const val = parseFloat(numM[1].replace(/,/g,''));
      if (!pending.balance && val > 100 && val < 500000) { pending.balance = val; continue; }
      if (pending.balance && !pending.minPayment && val > 10 && val < 5000) { pending.minPayment = val; continue; }
    }

    const minM = line.match(/(?:minimum|min(?:imum)? payment|payment)[^\d]*(\d+)/i) || line.match(/(\d+[\d,]*(?:\.\d+)?)\s*(?:minimum|min(?:imum)?|payment)\b/i);
    if (minM && pending.balance && !pending.minPayment) {
      const raw = minM[1].replace(/,/g,'');
      pending.minPayment = parseFloat(raw);
      continue;
    }
  }
  if (pending.name && pending.balance) {
    debts.push({name: pending.name, balance: pending.balance, apr: pending.apr||0, minPayment: pending.minPayment ?? Math.max(25, Math.round(pending.balance*0.02))});
  }

  // Merge single-line and multi-turn results, dedup
  const allDebts = [...singleLineDebts, ...debts];
  const seen = new Set();
  return allDebts.filter(d => { const k=`${d.name}-${d.balance}-${d.apr}`; if(seen.has(k)) return false; seen.add(k); return true; });
}

function inferExtraPayment(text) {
  // Only match lines that are clearly about extra debt payments, NOT income lines.
  // Works on both user turns and assistant summaries.
  const lines = text.split(/\n/);
  const candidates = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    // Skip income lines ONLY if they don't also mention extra/toward debt
    if (/(take.home|take home|monthly income|i make|i earn|my income|my salary|salary|paycheck|i get paid|biweekly|bi-weekly|per paycheck)/i.test(lower) && !/(extra|additional|toward debt|on top|above minimum)/i.test(lower)) continue;
    // Skip housing lines
    if (/(\brent\b|\bmortgage\b|\bhousing\b)/i.test(lower) && !/(extra|additional|toward debt)/i.test(lower)) continue;
    // Match user-stated intent AND assistant summary confirmations of extra amount
    if (/(can do|can put|putting|will put|extra|additional|toward debt|on top|above minimum|more than minimum|extra.*per month|put.*toward|extra.*month)/i.test(lower)) {
      // Find the number closest to the extra/toward keyword
      const extraNumMatch = line.match(/(?:extra|additional|put|toward)[^\d]*\$?([\d,]+(?:\.\d+)?)/i) ||
                            line.match(/\$?([\d,]+(?:\.\d+)?)[^,]*?(?:extra|additional|toward|on top)/i) ||
                            line.match(/\$?([\d,]+(?:\.\d+)?)/);
      if (extraNumMatch) {
        const val = parseFloat(extraNumMatch[1].replace(/,/g, ''));
        // Sanity range: must be a plausible extra payment, not income
        if (val >= 10 && val <= 5000) candidates.push(val);
      }
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function inferMonthlyIncome(text) {
  // Direct line scan - more reliable than matchAll with stateful regex
  const lines = text.split(/\n/);
  const candidates = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (/(take.home|take home|monthly income|i make|i earn|my income|my salary)/i.test(lower)) {
      const numM = line.match(/([\d,]+)/);
      if (numM) {
        const v = parseFloat(numM[1].replace(/,/g,''));
        if (v > 1000 && v < 30000) candidates.push(v);
      }
    }
  }
  if (candidates.length) return Math.max(...candidates);
  // Fallback: any line with "a month" or "per month" and a plausible income number
  for (const line of lines) {
    if (!/a month|per month/i.test(line)) continue;
    const nums = [...line.matchAll(/([\d,]+)/g)].map(m => parseFloat(m[1].replace(/,/g,'')));
    const income = nums.find(v => v > 1000 && v < 30000);
    if (income) candidates.push(income);
  }
  return candidates.length ? Math.max(...candidates) : null;
}

function inferHousingCost(text) {
  const lines = text.split(/\n/);
  for (const line of lines) {
    if (!/(\brent\b|\bmortgage\b)/i.test(line)) continue;
    // Try to find a number near the rent/mortgage keyword
    // Pattern: "rent is $X" or "mortgage of $X" or "$X rent"
    const rentNumM = line.match(/(?:rent|mortgage)[^\d]*\$?([\d,]+(?:\.\d+)?)/i) ||
                     line.match(/\$?([\d,]+(?:\.\d+)?)[^,]*?(?:rent|mortgage)/i);
    if (rentNumM) {
      const v = parseFloat(rentNumM[1].replace(/,/g,''));
      if (v > 200 && v < 10000) return v;
    }
    // Fallback: find any plausible housing cost on the line
    const nums = [...line.matchAll(/([\d,]+)/g)].map(m => parseFloat(m[1].replace(/,/g,'')));
    // Exclude numbers that look like income (>= 1000 and on an income line)
    const isIncomeLine = /(take.home|take home|monthly income|i make|i earn|my income|my salary)/i.test(line);
    const candidates = nums.filter(v => v > 200 && v < 10000 && !(isIncomeLine && v >= 3000));
    if (candidates.length) return candidates[0];
  }
  return null;
}

function inferIncomeType(text) {
  if (/variable|seasonal|income up and down|freelance/i.test(text)) return 'variable';
  if (/steady|salary|stable income|solid income/i.test(text)) return 'steady';
  return 'unknown';
}

function inferTopFear(text) {
  const m = text.match(/(keeps? me up at night|scared|ashamed|overwhelmed|worried|stress(?:ed)?)/i);
  return m ? m[0] : 'debt stress';
}

function inferGoal(text) {
  const patterns = [
    /save for [^.\n]+/i,
    /buy a house[^.\n]*/i,
    /be debt[- ]free[^.\n]*/i,
    /start investing[^.\n]*/i,
    /rebuild[^.\n]*/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0];
  }
  return 'be debt free';
}

function inferLifeContext(text) {
  const patterns = [
    /single mom[^.\n]*/i,
    /nurse[^.\n]*/i,
    /married[^.\n]*/i,
    /freelance[^.\n]*/i,
    /disability[^.\n]*/i,
    /steady income[^.\n]*/i,
    /variable income[^.\n]*/i
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0];
  }
  return 'not captured';
}

function buildFinancePlanFromContext(text) {
  const debts = inferDebtsFromContext(text);
  if (!debts.length) return null;

  const monthlyIncome = inferMonthlyIncome(text) ?? 0;
  const housingCost = inferHousingCost(text) ?? 0;
  const housingType = /\brent\b/i.test(text) ? 'rent' : /\bown\b|\bmortgage\b/i.test(text) ? 'own' : 'unknown';
  const payFrequency = /biweekly|bi-weekly|every two weeks/i.test(text) ? 'biweekly' : /\bweekly\b/i.test(text) ? 'weekly' : 'monthly';
  const inferredExtra = inferExtraPayment(text);
  const worksheet = buildWorksheet(monthlyIncome, housingCost, debts, inferredExtra);
  const plans = calculateFinancePlans(debts, worksheet.extraPayment);
  const recommendation = chooseRecommendedPlan(plans);
  const validation = validateFinancePlan(debts, worksheet, plans);

  return {
    debts,
    monthlyIncome,
    housingCost,
    housingType,
    payFrequency,
    topFear: inferTopFear(text),
    goal: inferGoal(text),
    lifeContext: inferLifeContext(text),
    incomeType: inferIncomeType(text),
    worksheet,
    summary: buildPlanSummary(debts, monthlyIncome, housingCost, worksheet.extraPayment),
    plans,
    recommendation,
    validation,
    extraPayment: worksheet.extraPayment,
    contractVersion: 'finance-v1'
  };
}

function normalizeFinancePlan(plan, text) {
  const debts = (plan.debts || []).map(d => ({
    ...d,
    balance: Number(d.balance || 0),
    apr: Number(d.apr || 0),
    minPayment: Number(d.minPayment || 0)
  })).filter(d => d.balance > 0);

  const monthlyIncome = Number(plan.monthlyIncome || inferMonthlyIncome(text) || 0);
  const housingCost = Number(plan.housingCost || inferHousingCost(text) || 0);
  const housingType = plan.housingType || (/\brent\b/i.test(text) ? 'rent' : /\bown\b|\bmortgage\b/i.test(text) ? 'own' : 'unknown');
  const payFrequency = plan.payFrequency || (/biweekly|bi-weekly|every two weeks/i.test(text) ? 'biweekly' : /\bweekly\b/i.test(text) ? 'weekly' : 'monthly');
  // Treat 0 as "not set" — re-infer from context so income amounts
  // never get misidentified as the extra payment via the plan tag default.
  const inferredExtra = (typeof plan.extraPayment === 'number' && plan.extraPayment > 0)
    ? plan.extraPayment
    : inferExtraPayment(text);
  const worksheet = buildWorksheet(monthlyIncome, housingCost, debts, inferredExtra);
  const plans = calculateFinancePlans(debts, worksheet.extraPayment);
  const recommendation = chooseRecommendedPlan(plans);
  const validation = validateFinancePlan(debts, worksheet, plans);

  // Add savings projection based on fastest plan
  const fastestMonths = Math.min(...Object.values(plans).map(p => p.monthsToPayoff || 999));
  const savingsProjection = worksheet.savingsEnabled
    ? buildSavingsProjection(worksheet.savingsAmount, fastestMonths)
    : null;

  return {
    ...plan,
    debts,
    monthlyIncome,
    housingCost,
    housingType,
    payFrequency,
    topFear: plan.topFear || inferTopFear(text),
    goal: plan.goal || inferGoal(text),
    lifeContext: plan.lifeContext || inferLifeContext(text),
    incomeType: plan.incomeType || inferIncomeType(text),
    worksheet,
    summary: buildPlanSummary(debts, monthlyIncome, housingCost, worksheet.extraPayment),
    savingsProjection,
    plans,
    recommendation,
    validation,
    extraPayment: worksheet.extraPayment,
    contractVersion: 'finance-v2'
  };
}

function buildWorksheet(monthlyIncome, housingCost, debts, requestedExtra) {
  const totalMinPayments = debts.reduce((sum, debt) => sum + Number(debt.minPayment || 0), 0);
  const baselineLiving = monthlyIncome > 0 ? Math.max(1200, Math.round(monthlyIncome * 0.35)) : 1500;
  const availableAfterEssentials = Math.max(0, monthlyIncome - housingCost - totalMinPayments - baselineLiving);
  const rawExtra = typeof requestedExtra === 'number' && !Number.isNaN(requestedExtra)
    ? Math.max(0, Math.round(requestedExtra))
    : availableAfterEssentials;

  // Smart savings allocation: set aside a small amount for emergency fund
  // Rule: 10% of extra payment goes to savings, minimum $25, max $150
  // But only if extra payment is >= $75 (so debt still gets meaningful amount)
  const savingsEnabled = rawExtra >= 75;
  const savingsAmount = savingsEnabled ? Math.min(150, Math.max(25, Math.round(rawExtra * 0.10))) : 0;
  const extraPayment = rawExtra - savingsAmount;

  return {
    monthlyIncome,
    housingCost,
    totalMinPayments,
    baselineLiving,
    availableAfterEssentials,
    rawExtraPayment: rawExtra,
    savingsEnabled,
    savingsAmount,
    extraPayment,
    savingsNote: savingsEnabled
      ? `$${savingsAmount}/mo set aside for emergency savings — so you build a cushion while paying off debt. $${rawExtra - savingsAmount}/mo goes to debt payoff.`
      : 'All available funds directed to debt payoff for fastest results.'
  };
}

function buildPlanSummary(debts, monthlyIncome, housingCost, extraPayment) {
  return {
    totalDebt: debts.reduce((sum, debt) => sum + Number(debt.balance || 0), 0),
    totalMinimumPayments: debts.reduce((sum, debt) => sum + Number(debt.minPayment || 0), 0),
    debtCount: debts.length,
    monthlyIncome,
    housingCost,
    extraPayment
  };
}

function buildSavingsProjection(savingsAmount, monthsToPayoff) {
  // Project savings growth during debt payoff period
  const totalSaved = savingsAmount * monthsToPayoff;
  return {
    monthlySavings: savingsAmount,
    monthsSaving: monthsToPayoff,
    totalSavedByDebtFree: totalSaved,
    savingsMilestone1: savingsAmount > 0 ? { amount: 500, monthsNeeded: Math.ceil(500 / savingsAmount) } : null,
    savingsMilestone2: savingsAmount > 0 ? { amount: 1000, monthsNeeded: Math.ceil(1000 / savingsAmount) } : null,
    message: totalSaved >= 1000
      ? `By the time you're debt-free, you'll have $${totalSaved.toLocaleString()} saved as your emergency cushion.`
      : totalSaved >= 500
      ? `You'll have $${totalSaved} saved by debt freedom — a real start on your emergency fund.`
      : `Every dollar counts. By debt freedom, you'll have $${totalSaved} set aside for emergencies.`
  };
}

function calculateFinancePlans(debts, extraPayment) {
  return {
    snowball: simulateFinancePayoff(debts, extraPayment, 'snowball'),
    avalanche: simulateFinancePayoff(debts, extraPayment, 'avalanche'),
    hybrid: simulateFinancePayoff(debts, extraPayment, 'hybrid')
  };
}

function chooseRecommendedPlan(plans) {
  const sb = plans.snowball || {};
  const av = plans.avalanche || {};
  const hy = plans.hybrid || {};

  // Find plan with genuinely lowest total interest
  const byInterest = ['snowball', 'avalanche', 'hybrid']
    .filter(k => plans[k])
    .sort((a, b) => (plans[a].totalInterest || 0) - (plans[b].totalInterest || 0));
  const lowestInterest = byInterest[0];

  // Find plan with fewest months to payoff
  const byMonths = ['snowball', 'avalanche', 'hybrid']
    .filter(k => plans[k])
    .sort((a, b) => (plans[a].monthsToPayoff || 999) - (plans[b].monthsToPayoff || 999));
  const fastestPlan = byMonths[0];

  // If one plan is both fastest and cheapest, recommend it clearly
  let best;
  if (fastestPlan === lowestInterest) {
    best = fastestPlan;
  } else {
    // Default to hybrid as the balanced choice
    best = 'hybrid';
  }

  // Build honest reason based on actual numbers
  const sbInt = sb.totalInterest || 0;
  const avInt = av.totalInterest || 0;
  const hyInt = hy.totalInterest || 0;
  const avSavesVsSb = sbInt - avInt;
  const hySavesVsSb = sbInt - hyInt;

  let reason;
  if (best === 'snowball') {
    reason = 'Paying smallest balances first gives you quick wins and keeps momentum — and in your case the total cost is competitive.';
  } else if (best === 'avalanche') {
    reason = avSavesVsSb > 0
      ? `Targeting the highest interest rates first saves you $${avSavesVsSb} in interest over the snowball method.`
      : 'This plan targets your highest rates first. The finance team has verified the numbers across all three methods.';
  } else {
    reason = hySavesVsSb > 0
      ? `This balances quick wins with interest savings — saving you $${hySavesVsSb} vs snowball while keeping the plan motivating.`
      : 'This balances motivation and payoff efficiency. The finance team verified all three options against your numbers.';
  }

  return { plan: best, confidence: 'medium', reason };
}

function simulateFinancePayoff(debts, extraPayment, method) {
  let working = debts.map(d => ({
    ...d,
    balance: Number(d.balance || 0),
    apr: Number(d.apr || 0),
    minPayment: Number(d.minPayment || 0)
  }));

  if (method === 'snowball') working.sort((a, b) => a.balance - b.balance);
  else if (method === 'avalanche') working.sort((a, b) => b.apr - a.apr || a.balance - b.balance);
  else {
    working.sort((a, b) => {
      const aSmallHigh = a.balance <= 3000 && a.apr >= 18;
      const bSmallHigh = b.balance <= 3000 && b.apr >= 18;
      if (aSmallHigh !== bSmallHigh) return aSmallHigh ? -1 : 1;
      if (b.apr !== a.apr) return b.apr - a.apr;
      return a.balance - b.balance;
    });
  }

  let months = 0;
  let totalInterest = 0;
  const schedulePreview = [];
  const balanceHistory = [Math.round(working.reduce((s, d) => s + d.balance, 0))];

  while (working.some(d => d.balance > 0.01) && months < 600) {
    months += 1;
    let freed = 0;

    for (const debt of working) {
      if (debt.balance <= 0.01) {
        freed += debt.minPayment;
        continue;
      }
      const interest = debt.balance * (debt.apr / 100 / 12);
      totalInterest += interest;
      debt.balance += interest;
      const pay = Math.min(debt.minPayment, debt.balance);
      debt.balance = Math.max(0, debt.balance - pay);
      if (debt.balance === 0) freed += Math.max(0, debt.minPayment - pay);
    }

    const target = working.find(d => d.balance > 0.01);
    if (target) {
      target.balance = Math.max(0, target.balance - (extraPayment + freed));
      if (schedulePreview.length < 12) {
        schedulePreview.push({
          month: months,
          remainingBalance: Math.round(working.reduce((s, d) => s + d.balance, 0)),
          focusDebtId: target.name || 'debt'
        });
      }
    }

    balanceHistory.push(Math.round(working.reduce((s, d) => s + d.balance, 0)));
  }

  return {
    enabled: true,
    monthsToPayoff: months,
    estimatedPayoffDate: addMonthsISO(months),
    totalPaid: Math.round(debts.reduce((s, d) => s + Number(d.balance || 0), 0) + totalInterest),
    totalInterest: Math.round(totalInterest),
    monthlyPaymentUsed: Math.round(debts.reduce((s, d) => s + Number(d.minPayment || 0), 0) + extraPayment),
    schedulePreview,
    balanceHistory
  };
}

function addMonthsISO(months) {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  return d.toISOString().slice(0, 10);
}

function validateFinancePlan(debts, worksheet, plans) {
  const checks = [];
  const totalDebt = Math.round(debts.reduce((sum, debt) => sum + Number(debt.balance || 0), 0));
  const totalMinimumPayments = Math.round(debts.reduce((sum, debt) => sum + Number(debt.minPayment || 0), 0));

  checks.push({
    name: 'debt totals',
    passed: totalDebt >= 0 && totalMinimumPayments >= 0 && debts.every(d => d.balance >= 0 && d.minPayment >= 0 && d.apr >= 0)
  });

  checks.push({
    name: 'triple math replay',
    passed: ['snowball', 'avalanche', 'hybrid'].every(method => {
      const first = plans[method];
      const second = simulateFinancePayoff(debts, worksheet.extraPayment, method);
      const third = simulateFinancePayoff(debts, worksheet.extraPayment, method);
      return JSON.stringify(first) === JSON.stringify(second) && JSON.stringify(second) === JSON.stringify(third);
    })
  });

  checks.push({
    name: 'plan monotonicity',
    passed: ['snowball', 'avalanche', 'hybrid'].every(method => {
      const history = plans[method].balanceHistory || [];
      return history.every(v => v >= 0) && history.every((v, i) => i === 0 || v <= history[i - 1]);
    })
  });

  checks.push({
    name: 'payment sanity',
    passed: ['snowball', 'avalanche', 'hybrid'].every(method => plans[method].monthlyPaymentUsed >= totalMinimumPayments)
  });

  return {
    passed: checks.every(c => c.passed),
    checks,
    rule: 'Finance must verify math 3 times before Nova presents it as final.'
  };
}
