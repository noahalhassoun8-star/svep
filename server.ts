import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT) || 3000;
const MODEL = 'gemini-helium';

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function formatGeminiError(err: unknown): { status: number; error: string } {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      error: 'AI-tjänsten kunde inte autentiseras. Kontrollera GEMINI_API_KEY under Settings > Secrets.',
    };
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return {
      status: 429,
      error: 'AI-kvoten är tillfälligt full. Vänta en stund och försök igen.',
    };
  }
  return {
    status: 500,
    error: `Kunde inte slutföra AI-analysen just nu: ${message.slice(0, 180)}`,
  };
}

interface AtsHint {
  systemGuess: string;
  isRetailOrMajor: boolean;
  shortTip: string;
}

function detectAtsInfo(employer: string, url: string, headline: string): AtsHint {
  const u = (url || '').toLowerCase();
  const emp = (employer || '').toLowerCase();
  const hl = (headline || '').toLowerCase();

  if (u.includes('teamtailor')) {
    return {
      systemGuess: 'Teamtailor',
      isRetailOrMajor: true,
      shortTip: 'Använder Teamtailor. Lyft konkreta nyckelord tidigt och håll CV:t enkelt i en kolumn.',
    };
  }
  if (u.includes('varbi')) {
    return {
      systemGuess: 'Varbi',
      isRetailOrMajor: true,
      shortTip: 'Använder Varbi. Matcha exakta kompetensord från annonsen under "Kompetenser".',
    };
  }
  if (u.includes('reachmee')) {
    return {
      systemGuess: 'ReachMee',
      isRetailOrMajor: true,
      shortTip: 'Använder ReachMee. Svara tydligt på tillgänglighet (kväll/helg) och nyckelkrav.',
    };
  }
  if (u.includes('jobylon')) {
    return {
      systemGuess: 'Jobylon',
      isRetailOrMajor: true,
      shortTip: 'Använder Jobylon. Korta punktlistor och tydlig PDF läses bäst av systemet.',
    };
  }
  if (u.includes('successfactors') || u.includes('sap') || u.includes('workday')) {
    return {
      systemGuess: 'Workday / SuccessFactors',
      isRetailOrMajor: true,
      shortTip: 'Stort globalt ATS-system. Undvik tabeller/ikoner i CV:t och använd standardrubriker.',
    };
  }
  if (u.includes('grade') || u.includes('intelliplan') || u.includes('recman')) {
    return {
      systemGuess: 'Rekryteringssystem (Grade / Intelliplan)',
      isRetailOrMajor: true,
      shortTip: 'Använd exakta ord som står i annonsens kravlista för att hamna högre i filtreringen.',
    };
  }

  if (
    emp.includes('willys') ||
    emp.includes('axfood') ||
    emp.includes('hemköp') ||
    emp.includes('hemkop') ||
    emp.includes('ica') ||
    emp.includes('coop') ||
    emp.includes('lidl') ||
    emp.includes('city gross')
  ) {
    return {
      systemGuess: 'ATS-filtrering (Dagligvaruhandel)',
      isRetailOrMajor: true,
      shortTip:
        'Stora matkedjor filtrerar ofta på kundbemötande, kassavana, plock, varupåfyllning och helgtillgänglighet.',
    };
  }

  if (
    emp.includes('h&m') ||
    emp.includes('zara') ||
    emp.includes('stadium') ||
    emp.includes('elgiganten') ||
    emp.includes('clas ohlson') ||
    emp.includes('espresso') ||
    emp.includes('mcdonald') ||
    emp.includes('max burgers') ||
    hl.includes('butik') ||
    hl.includes('kassa')
  ) {
    return {
      systemGuess: 'ATS-filtrering (Handel & service)',
      isRetailOrMajor: true,
      shortTip: 'Tydliga rubriker, serviceinriktade ord och exakta tider du kan jobba ökar träffen.',
    };
  }

  return {
    systemGuess: 'Standard-CV / manuell eller ATS-granskning',
    isRetailOrMajor: false,
    shortTip: 'Använd ett rent, enkolumns PDF-CV med samma nyckelord som i annonsen.',
  };
}

interface RawJobHit {
  id?: string;
  headline?: string;
  employer?: { name?: string };
  workplace_address?: {
    city?: string;
    municipality?: string;
    region?: string;
  };
  description?: { text?: string };
  application_details?: {
    url?: string;
    email?: string;
  };
  webpage_url?: string;
  publication_date?: string;
  application_deadline?: string;
  working_hours_type?: { label?: string };
  employment_type?: { label?: string };
  duration?: { label?: string };
  salary_type?: { label?: string };
  experience_required?: boolean;
  driving_license_required?: boolean;
  must_have?: { skills?: Array<{ label?: string }> };
  nice_to_have?: { skills?: Array<{ label?: string }> };
  logo_url?: string;
}

function normalizeJobHit(hit: RawJobHit) {
  const employer = hit.employer?.name?.trim() || 'Arbetsgivare';
  const headline = hit.headline?.trim() || 'Ledigt jobb';
  const appUrl = hit.application_details?.url || '';
  const webpageUrl = hit.webpage_url || '';
  const city =
    hit.workplace_address?.city?.trim() ||
    hit.workplace_address?.municipality?.trim() ||
    hit.workplace_address?.region?.trim() ||
    'Sverige';

  return {
    id: String(hit.id || Math.random().toString(36).slice(2)),
    headline,
    employer,
    workplaceCity: city,
    municipality: hit.workplace_address?.municipality?.trim() || '',
    region: hit.workplace_address?.region?.trim() || '',
    description: hit.description?.text?.trim() || 'Ingen beskrivning angiven i annonsen.',
    applicationUrl: appUrl || webpageUrl,
    applicationEmail: hit.application_details?.email?.trim() || '',
    webpageUrl: webpageUrl || appUrl,
    publishedAt: hit.publication_date || '',
    deadline: hit.application_deadline || '',
    workingHoursType: hit.working_hours_type?.label || '',
    employmentType: hit.employment_type?.label || '',
    duration: hit.duration?.label || '',
    salaryType: hit.salary_type?.label || '',
    experienceRequired: Boolean(hit.experience_required),
    drivingLicenseRequired: Boolean(hit.driving_license_required),
    mustHaveSkills: (hit.must_have?.skills || [])
      .map((s) => s.label?.trim() || '')
      .filter(Boolean)
      .slice(0, 12),
    niceToHaveSkills: (hit.nice_to_have?.skills || [])
      .map((s) => s.label?.trim() || '')
      .filter(Boolean)
      .slice(0, 12),
    logoUrl: hit.logo_url || '',
    atsHint: detectAtsInfo(employer, appUrl || webpageUrl, headline),
  };
}

function safeJsonParse<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  const cleaned = raw
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

const app = express();
app.use(express.json({ limit: '12mb' }));

// Live jobs from Arbetsförmedlingen Platsbanken (JobTech Dev open API)
app.get('/api/jobs', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 120);
    const location = String(req.query.location || '').trim().slice(0, 80);
    const scope = String(req.query.scope || 'alla').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 24, 1), 50);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const parts: string[] = [];
    if (q) parts.push(q);
    if (location) parts.push(location);
    if (scope === 'deltid') parts.push('deltid OR extrajobb OR helg');
    if (scope === 'sommar') parts.push('sommarjobb OR feriejobb');
    if (scope === 'heltid') parts.push('heltid');

    const searchQuery = parts.join(' ').trim();
    const url = new URL('https://jobsearch.api.jobtechdev.se/search');
    if (searchQuery) url.searchParams.set('q', searchQuery);
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('sort', 'pubdate-desc');

    const response = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'SvepStudentJobApp/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!response.ok) {
      res.status(502).json({
        error: 'Kunde inte hämta jobb från Arbetsförmedlingen Platsbanken just nu.',
      });
      return;
    }

    const data = (await response.json()) as {
      total?: { value?: number };
      hits?: RawJobHit[];
    };

    const hits = Array.isArray(data.hits) ? data.hits : [];
    const jobs = hits.map(normalizeJobHit);

    res.json({
      total: data.total?.value ?? jobs.length,
      offset,
      limit,
      jobs,
      source: 'Arbetsförmedlingen Platsbanken',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Nätverksfel';
    res.status(502).json({
      error: `Anslutningen till Platsbanken misslyckades: ${message}`,
    });
  }
});

// Parse uploaded or pasted CV using Gemini
app.post('/api/ai/parse-cv', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'AI-tolkning kräver GEMINI_API_KEY under Settings > Secrets. Du kan fylla i ditt CV manuellt nedan.',
    });
    return;
  }

  try {
    const { text, fileBase64, mimeType, fileName } = req.body as {
      text?: string;
      fileBase64?: string;
      mimeType?: string;
      fileName?: string;
    };

    const promptText = `Du är en expert på svenska student-CV:n. Extrahera strukturerad information ur bifogat CV på svenska.
Fyll bara i fakta som faktiskt finns i CV:t; hitta inte på jobb, telefonnummer eller utbildningar.
Om ett fält saknas, lämna det som tom sträng "" eller tom lista [].`;

    const allowedDocTypes = new Set([
      'application/pdf',
      'image/png',
      'image/jpeg',
      'image/webp',
    ]);

    let inputPayload:
      | string
      | Array<
          | { type: 'text'; text: string }
          | { type: 'image'; mime_type: string; data: string }
          | { type: 'document'; mime_type: string; data: string }
        >;

    if (fileBase64 && mimeType && allowedDocTypes.has(mimeType)) {
      const cleanBase64 = fileBase64.includes(',') ? fileBase64.split(',')[1] : fileBase64;
      if (mimeType.startsWith('image/')) {
        inputPayload = [
          { type: 'image', mime_type: mimeType, data: cleanBase64 },
          { type: 'text', text: `${promptText}\nFilnamn: ${String(fileName || '').slice(0, 120)}` },
        ];
      } else {
        inputPayload = [
          { type: 'document', mime_type: mimeType, data: cleanBase64 },
          { type: 'text', text: `${promptText}\nFilnamn: ${String(fileName || '').slice(0, 120)}` },
        ];
      }
    } else if (text && String(text).trim().length > 10) {
      inputPayload = `${promptText}\n\nCV-TEXT:\n${String(text).slice(0, 15000)}`;
    } else {
      res.status(400).json({ error: 'Skicka in CV-text eller en PDF/bildfil att tolka.' });
      return;
    }

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: inputPayload,
      system_instruction: 'Returnera enbart giltig JSON enligt angivet schema på svenska.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            fullName: { type: 'string' },
            email: { type: 'string' },
            phone: { type: 'string' },
            city: { type: 'string' },
            birthYear: { type: 'string' },
            summary: { type: 'string' },
            availability: { type: 'string' },
            drivingLicense: { type: 'string' },
            languages: { type: 'array', items: { type: 'string' } },
            skills: { type: 'array', items: { type: 'string' } },
            education: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  school: { type: 'string' },
                  program: { type: 'string' },
                  period: { type: 'string' },
                },
                required: ['school', 'program', 'period'],
              },
            },
            experience: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  company: { type: 'string' },
                  period: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['role', 'company', 'period', 'description'],
              },
            },
          },
          required: [
            'fullName',
            'email',
            'phone',
            'city',
            'birthYear',
            'summary',
            'availability',
            'drivingLicense',
            'languages',
            'skills',
            'education',
            'experience',
          ],
        },
      },
    });

    const parsed = safeJsonParse<Record<string, unknown> | null>(interaction.output_text, null);
    if (!parsed) {
      res.status(502).json({ error: 'Kunde inte tolka svaret från AI-tjänsten. Försök igen.' });
      return;
    }

    res.json({ profile: parsed });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

// Deep ATS analysis of student CV against a real job listing
app.post('/api/ai/ats-analyze', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'ATS-analys med AI kräver GEMINI_API_KEY under Settings > Secrets.',
    });
    return;
  }

  try {
    const { profile, job } = req.body as {
      profile?: Record<string, unknown>;
      job?: {
        headline?: string;
        employer?: string;
        description?: string;
        mustHaveSkills?: string[];
        niceToHaveSkills?: string[];
        atsHint?: { systemGuess?: string };
      };
    };

    if (!profile || !job || !job.headline) {
      res.status(400).json({ error: 'Både CV-profil och jobbannons krävs.' });
      return;
    }

    const prompt = `Analysera hur väl denna svenska students CV klarar ett ATS-system (rekryteringssystem som Teamtailor, ReachMee, Varbi, Jobylon – t.ex. hos Willys, ICA, Coop, restaurang eller lager) för följande jobbannons.

JOBBANNONS:
Titel: ${String(job.headline).slice(0, 200)}
Arbetsgivare: ${String(job.employer || '').slice(0, 120)}
Misstänkt ATS: ${String(job.atsHint?.systemGuess || 'Okänt')}
Krav/kompetenser: ${(job.mustHaveSkills || []).join(', ')}
Meriterande: ${(job.niceToHaveSkills || []).join(', ')}
Beskrivning:
${String(job.description || '').slice(0, 4500)}

KANDIDATENS CV:
${JSON.stringify(profile).slice(0, 5000)}

Instruktioner:
- Var ärlig, konkret och uppmuntrande på enkel svenska.
- Sätt en realistisk poäng 0–100 baserat på nyckelordsmatch, erfarenhet, tillgänglighet och tydlighet.
- I missingKeywords: ge korta, konkreta kompetensord (1–3 ord) som faktiskt nämns i annonsen eller branschen och saknas i CV:t (max 8 st).
- I improvements: ge 3–5 konkreta förbättringar med exakt förslag på text som studenten kan lägga till i sitt CV (om de faktiskt har den egenskapen/erfarenheten).
- I employerAtsTip: ge 1 praktiskt tips om just denna typ av arbetsgivare och hur deras ATS sorterar ansökningar.`;

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: prompt,
      system_instruction:
        'Du är en svensk karriärcoach och ATS-specialist som hjälper unga och studenter att få jobb i Sverige. Svara enbart med giltig JSON.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            score: { type: 'integer', description: 'ATS-poäng mellan 0 och 100' },
            summary: { type: 'string' },
            matchedKeywords: { type: 'array', items: { type: 'string' } },
            missingKeywords: { type: 'array', items: { type: 'string' } },
            improvements: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  area: { type: 'string' },
                  advice: { type: 'string' },
                  exampleText: { type: 'string' },
                },
                required: ['area', 'advice', 'exampleText'],
              },
            },
            employerAtsTip: { type: 'string' },
          },
          required: [
            'score',
            'summary',
            'matchedKeywords',
            'missingKeywords',
            'improvements',
            'employerAtsTip',
          ],
        },
      },
    });

    const parsed = safeJsonParse<Record<string, unknown> | null>(interaction.output_text, null);
    if (!parsed) {
      res.status(502).json({ error: 'Kunde inte tolka ATS-analysen.' });
      return;
    }

    res.json({
      report: {
        ...parsed,
        analyzedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

// Generate tailored Swedish cover letter & application packet
app.post('/api/ai/generate-application', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'Automatiskt personligt brev kräver GEMINI_API_KEY under Settings > Secrets.',
    });
    return;
  }

  try {
    const { profile, job } = req.body as {
      profile?: Record<string, unknown>;
      job?: {
        headline?: string;
        employer?: string;
        workplaceCity?: string;
        description?: string;
        mustHaveSkills?: string[];
      };
    };

    if (!profile || !job || !job.headline) {
      res.status(400).json({ error: 'Både CV-profil och jobbannons krävs.' });
      return;
    }

    const prompt = `Skriv ett naturligt, rakt och mänskligt personligt brev på svenska för en ung student som söker jobbet nedan.
Undvik klyschor som "jag brinner för", "spännande utmaning", "driven lagspelare" i överflöd. Håll det kort (ca 160–220 ord), lättläst, ärligt och anpassat till just arbetsgivaren och stad.
Hitta INTE på erfarenheter som inte finns i profilen. Nämn tillgänglighet och att personen bifogar sitt CV.

JOBB:
Titel: ${String(job.headline).slice(0, 200)}
Arbetsgivare: ${String(job.employer || '').slice(0, 120)}
Ort: ${String(job.workplaceCity || '').slice(0, 80)}
Nyckelkompetenser: ${(job.mustHaveSkills || []).join(', ')}
Beskrivning:
${String(job.description || '').slice(0, 4000)}

STUDENTENS PROFIL:
${JSON.stringify(profile).slice(0, 4500)}`;

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: prompt,
      system_instruction:
        'Du hjälper svenska ungdomar och studenter att skriva ärliga, korta och proffsiga jobbansökningar. Svara enbart med giltig JSON.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            subject: { type: 'string', description: 'Kort ämnesrad för mejl/ansökan' },
            coverLetter: { type: 'string', description: 'Hela det personliga brevet med radbrytningar' },
            quickPitch: {
              type: 'string',
              description: '2 korta meningar att klistra in i korta ansökningsformulär',
            },
            checklist: {
              type: 'array',
              items: { type: 'string' },
              description: '3 korta saker att dubbelkolla innan man skickar',
            },
          },
          required: ['subject', 'coverLetter', 'quickPitch', 'checklist'],
        },
      },
    });

    const parsed = safeJsonParse<Record<string, unknown> | null>(interaction.output_text, null);
    if (!parsed) {
      res.status(502).json({ error: 'Kunde inte generera personligt brev.' });
      return;
    }

    res.json({
      generated: {
        ...parsed,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

// Polish CV text snippet for ATS clarity
app.post('/api/ai/improve-cv', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'AI-förbättring kräver GEMINI_API_KEY under Settings > Secrets.',
    });
    return;
  }

  try {
    const { text, fieldType, targetRole } = req.body as {
      text?: string;
      fieldType?: string;
      targetRole?: string;
    };

    const safeText = String(text || '').trim().slice(0, 2000);
    if (!safeText) {
      res.status(400).json({ error: 'Skriv några rader text först så förbättrar jag den.' });
      return;
    }

    const prompt = `Förbättra denna svenska CV-text (${String(fieldType || 'profiltext')}) för en student som söker jobb som ${String(targetRole || 'butik, kafé, lager eller extrajobb')}.
Behåll samma sanna fakta men gör språket tydligt, konkret och ATS-vänligt (med naturliga nyckelord). Hitta inte på ny erfarenhet. Max 4 korta meningar.

ORIGINALTEXT:
${safeText}`;

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: prompt,
      system_instruction: 'Svara enbart med den förbättrade svenska CV-texten utan citattecken eller extra kommentarer.',
      store: false,
    });

    const improved = interaction.output_text?.trim() || '';
    if (!improved) {
      res.status(502).json({ error: 'Fick inget förslag tillbaka. Försök igen.' });
      return;
    }

    res.json({ improved });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

// Generate 5 tailored interview questions for a specific job listing
app.post('/api/ai/interview-questions', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'AI-intervjuträning kräver GEMINI_API_KEY under Settings > Secrets.',
    });
    return;
  }

  try {
    const { job, profile, lang } = req.body as {
      job?: { headline?: string; employer?: string; description?: string };
      profile?: Record<string, unknown>;
      lang?: 'sv' | 'en';
    };

    if (!job || !job.headline) {
      res.status(400).json({ error: 'Jobbannons krävs för att skapa intervjufrågor.' });
      return;
    }

    const isEn = lang === 'en';
    const prompt = isEn
      ? `Generate 5 realistic, practical job interview questions in English tailored for a young student applying to this role in Sweden. Include a short tip on what the interviewer actually listens for.

JOB:
Title: ${String(job.headline).slice(0, 200)}
Employer: ${String(job.employer || '').slice(0, 120)}
Description: ${String(job.description || '').slice(0, 3000)}

CANDIDATE:
${JSON.stringify(profile || {}).slice(0, 2000)}`
      : `Skapa 5 realistiska och praktiska intervjufrågor på svenska anpassade för en ung student som söker detta jobb. Ta med ett kort tips på vad chefen faktiskt lyssnar efter.

JOBB:
Titel: ${String(job.headline).slice(0, 200)}
Arbetsgivare: ${String(job.employer || '').slice(0, 120)}
Beskrivning: ${String(job.description || '').slice(0, 3000)}

KANDIDAT:
${JSON.stringify(profile || {}).slice(0, 2000)}`;

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: prompt,
      system_instruction: isEn
        ? 'You are a supportive Swedish career coach preparing young students for real interviews. Return only valid JSON.'
        : 'Du är en stöttande svensk jobbcoach som förbereder unga studenter inför riktiga intervjuer. Returnera enbart giltig JSON.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  question: { type: 'string' },
                  focusTip: { type: 'string' },
                },
                required: ['id', 'question', 'focusTip'],
              },
            },
          },
          required: ['questions'],
        },
      },
    });

    const parsed = safeJsonParse<{ questions?: Array<{ id: string; question: string; focusTip: string }> } | null>(
      interaction.output_text,
      null,
    );
    if (!parsed || !Array.isArray(parsed.questions)) {
      res.status(502).json({ error: 'Kunde inte skapa intervjufrågor just nu.' });
      return;
    }

    res.json({ questions: parsed.questions.slice(0, 5) });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

// Evaluate a student's interview answer and suggest a stronger phrasing
app.post('/api/ai/interview-feedback', async (req, res) => {
  const ai = getAiClient();
  if (!ai) {
    res.status(503).json({
      error: 'AI-feedback kräver GEMINI_API_KEY under Settings > Secrets.',
    });
    return;
  }

  try {
    const { question, answer, jobHeadline, employer, lang } = req.body as {
      question?: string;
      answer?: string;
      jobHeadline?: string;
      employer?: string;
      lang?: 'sv' | 'en';
    };

    const safeAnswer = String(answer || '').trim().slice(0, 2000);
    if (!question || safeAnswer.length < 5) {
      res.status(400).json({ error: lang === 'en' ? 'Write a short answer first.' : 'Skriv ett kort svar först.' });
      return;
    }

    const isEn = lang === 'en';
    const prompt = isEn
      ? `Evaluate this young student's interview answer in English for ${String(jobHeadline || 'a student job')} at ${String(employer || 'an employer')}.
Be honest, encouraging, and concrete. Give a score 1-10, concise feedback on what worked and what to tighten, plus an improved natural example answer.

Question: ${String(question).slice(0, 400)}
Student answer: ${safeAnswer}`
      : `Bedöm denna unga students intervjusvar på svenska för ${String(jobHeadline || 'ett studentjobb')} hos ${String(employer || 'arbetsgivaren')}.
Var ärlig, uppmuntrande och konkret. Ge ett betyg 1–10, kort feedback om vad som funkade och vad som kan bli bättre, samt ett naturligt förbättrat exempelsvar.

Fråga: ${String(question).slice(0, 400)}
Studentens svar: ${safeAnswer}`;

    const interaction = await ai.interactions.create({
      model: MODEL,
      input: prompt,
      system_instruction: isEn
        ? 'You are a friendly interview coach for students in Sweden. Return only valid JSON.'
        : 'Du är en schysst intervjucoach för unga och studenter i Sverige. Returnera enbart giltig JSON.',
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            score: { type: 'integer' },
            verdict: { type: 'string' },
            strengths: { type: 'string' },
            tipToImprove: { type: 'string' },
            betterExample: { type: 'string' },
          },
          required: ['score', 'verdict', 'strengths', 'tipToImprove', 'betterExample'],
        },
      },
    });

    const parsed = safeJsonParse<Record<string, unknown> | null>(interaction.output_text, null);
    if (!parsed) {
      res.status(502).json({ error: 'Kunde inte analysera svaret just nu.' });
      return;
    }

    res.json({ feedback: parsed });
  } catch (err) {
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({ error: formatted.error });
  }
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build missing');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Svep server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
