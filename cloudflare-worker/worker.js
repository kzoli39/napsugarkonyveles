const ALLOWED_ORIGINS = new Set([
  'https://www.napsugarkonyveles.hu',
  'https://napsugarkonyveles.hu',
  'http://localhost:4173',
  'http://localhost:5500',
  'http://127.0.0.1:4173',
  'http://127.0.0.1:5500'
]);

function isAllowedOrigin(origin) {
  if (ALLOWED_ORIGINS.has(origin)) {
    return true;
  }

  return /^https:\/\/[a-z0-9-]+\.github\.io$/i.test(origin);
}

class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function buildCorsHeaders(origin) {
  const allowOrigin = isAllowedOrigin(origin) ? origin : 'https://www.napsugarkonyveles.hu';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function json(data, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders
    }
  });
}

function sanitize(value) {
  return String(value || '')
    .trim()
    .replace(/[<>]/g, '');
}

function normalizePhone(value) {
  return String(value || '').trim().slice(0, 40);
}

async function parseIncomingPayload(request) {
  const contentType = request.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    return await request.json();
  }

  if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const formData = await request.formData();
    return Object.fromEntries(formData.entries());
  }

  throw new AppError('Nem támogatott tartalomtípus.', 415);
}

async function verifyTurnstile(token, remoteIp, env) {
  if (!env.TURNSTILE_SECRET_KEY) {
    return true;
  }

  if (!token) {
    return true;
  }

  const payload = new URLSearchParams();
  payload.append('secret', env.TURNSTILE_SECRET_KEY);
  payload.append('response', token);

  if (remoteIp) {
    payload.append('remoteip', remoteIp);
  }

  const verificationResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: payload
  });

  if (!verificationResponse.ok) {
    return false;
  }

  const verificationJson = await verificationResponse.json();
  return verificationJson.success === true;
}

async function sendEmail(payload, env) {
  if (!env.RESEND_API_KEY || !env.FROM_EMAIL || !env.TO_EMAIL) {
    throw new AppError('Hiányzik az e-mail-beállítás (RESEND_API_KEY, FROM_EMAIL vagy TO_EMAIL).', 500);
  }

  const emailBody = [
    `Nev: ${payload.name}`,
    `Email: ${payload.email}`,
    `Telefon: ${payload.phone || '-'}`,
    `Szolgaltatas: ${payload.service}`,
    `\nUzenet:\n${payload.message}`,
    `\nForras: ${payload.source || '-'}`,
    `Bongeszo: ${payload.userAgent || '-'}`
  ].join('\n');

  const resendResponse = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [env.TO_EMAIL],
      reply_to: payload.email,
      subject: 'Uj kapcsolatfelvetel - napsugarkonyveles.hu',
      text: emailBody
    })
  });

  if (!resendResponse.ok) {
    const errorText = await resendResponse.text();
    console.error('Resend API error', {
      status: resendResponse.status,
      body: errorText
    });
    throw new AppError('Az e-mail küldése sikertelen. Ellenőrizd a RESEND_API_KEY kulcsot és a feladó e-mail-domain hitelesítését a Resendben.', 502);
  }
}

function validatePayload(input) {
  const payload = {
    name: sanitize(input.name),
    email: sanitize(input.email),
    phone: normalizePhone(input.phone),
    service: sanitize(input.service),
    message: sanitize(input.message),
    company: sanitize(input.company),
    turnstileToken: sanitize(input.turnstileToken || input['cf-turnstile-response']),
    source: sanitize(input.source),
    userAgent: sanitize(input.userAgent)
  };

  if (!payload.name || !payload.email || !payload.service || !payload.message) {
    throw new AppError('Hiányzó kötelező mezők.', 400);
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(payload.email)) {
    throw new AppError('Érvénytelen e-mail-cím.', 400);
  }

  if (payload.message.length < 8) {
    throw new AppError('Az üzenet túl rövid.', 400);
  }

  return payload;
}

/* ── Reviews (Google) ── */

const REVIEWS_CACHE_SECONDS = 6 * 60 * 60;
const REVIEWS_PARTIAL_CACHE_SECONDS = 15 * 60;
const REVIEWS_MIN_RATING = 4;
const REVIEWS_PLACE_QUERIES = [
  'Napsugár Könyvelőiroda Ráckeve',
  'Napsugár Könyvelőiroda, 2300 Ráckeve, Berkenye utca 41.',
  'Napsugár könyvelő Ráckeve',
  'Napsugár Könyvelőiroda'
];

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

// Common Hungarian given names and surnames – used to tell "Horváth Beatrix" (Hungarian order)
// apart from "Beatrix Horváth" (Western order), so only the given name + initial is shown.
const HU_GIVEN_NAMES = new Set(`
  adel adrienn agi agnes agota aliz alexandra alma amalia amanda andrea angela angelika aniko anita anna annamaria
  antonia barbara beata beatrix bernadett bettina bianka blanka boglarka borbala brigitta cecilia csenge csilla
  dalma daniella diana dora dorina dorka dorottya edina edit elizabet emese emma eniko erika erzsebet eszter
  eva evelin fanni flora frida gabriella gizella greta gyongyi hajnalka hanna helga henrietta ibolya ildiko ilona
  iren irma iringo izabella jazmin johanna jolan judit julia julianna jutka kamilla karina karolina kata katalin
  kinga kitti klara klaudia kornelia krisztina laura lea leila lili lilla liliana linda luca lujza magdolna
  maja margit maria marianna marta matild melinda melani mercedesz mira monika napsugar natalia nikolett
  nikoletta nora noemi olga orsolya panna paula petra piroska rebeka reka renata rita roza sara szabina szandra
  szilvia szonja tamara timea tunde valeria vanda vera veronika viktoria vilma virag vivien zita zoe zsanett
  zsofia zsofi zsuzsanna zsuzsa
  adam adrian akos albert alex alexander andor andras antal arnold aron arpad attila balazs barnabas bela
  bence benedek benjamin bertalan botond csaba daniel david denes dezso dominik elek emil endre erik erno
  ferenc florian gabor gellert gergely gergo geza gusztav gyorgy gyula henrik hunor imre istvan ivan janos jeno
  jozsef kalman karoly kolos kornel kristof krisztian lajos laszlo levente lorand lorinc marcell mark marton
  matyas mate mihaly miklos milan mozes nandor nimrod norbert oliver oszkar otto pal patrik peter rajmund
  rezso richard robert roland sandor sebestyen simon szabolcs szilard tamas tibor tivadar vilmos viktor vince
  zalan zoltan zsigmond zsolt zsombor
`.split(/\s+/).map(normalizeName).filter(Boolean));

const HU_SURNAMES = new Set(`
  nagy kovacs toth szabo horvath varga kiss molnar nemeth farkas balogh papp takacs juhasz lakatos meszaros
  olah simon racz fekete szilagyi torok feher balazs gal kis szucs kocsis orsos pinter fodor szalai sipos magyar
  lukacs gulyas biro kiraly katona laszlo jakab bogdan balog sandor boros fazekas kelemen antal orosz somogyi
  fulop veres budai hegedus deak pal vincze bakos illes kozma szekeres vass sarkozi bodnar vida kramer pejko
  jakab szanto hajdu soos major csonka mate bartha barta vadasz
`.split(/\s+/).map(normalizeName).filter(Boolean));

function capitalize(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

// "Horváth Beatrix - Valami Kft." / "Beatrix Horváth" -> "Beatrix H."
function shortenAuthorName(name) {
  const cleaned = String(name || '').split(/\s[-–|]\s/)[0].replace(/[<>]/g, '').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);

  if (parts.length === 0) {
    return 'Ügyfél';
  }

  if (parts.length === 1) {
    return capitalize(parts[0]);
  }

  const first = parts[0];
  const last = parts[parts.length - 1];
  const firstKey = normalizeName(first);
  const lastKey = normalizeName(last);
  const hungarianOrder =
    (HU_SURNAMES.has(firstKey) && !HU_GIVEN_NAMES.has(firstKey)) ||
    (HU_GIVEN_NAMES.has(lastKey) && !HU_GIVEN_NAMES.has(firstKey));
  // Hungarian order: "Nagy Anna Mária" -> given "Anna", family "Nagy"
  const given = hungarianOrder ? (parts.slice(1).find(part => !/^.\.$/.test(part)) || parts[1]) : first;
  const family = hungarianOrder ? first : last;

  return `${capitalize(given)} ${family.charAt(0).toUpperCase()}.`;
}

async function resolvePlaceId(env) {
  if (env.GOOGLE_PLACE_ID) {
    return env.GOOGLE_PLACE_ID;
  }

  // Text Search with an ID-only field mask is a free SKU.
  for (const textQuery of REVIEWS_PLACE_QUERIES) {
    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': env.GOOGLE_PLACES_API_KEY,
        'X-Goog-FieldMask': 'places.id'
      },
      body: JSON.stringify({ textQuery, languageCode: 'hu', regionCode: 'HU' })
    });

    if (!response.ok) {
      throw new Error(`Places search failed (${response.status}): ${await response.text()}`);
    }

    const data = await response.json();
    const placeId = data.places && data.places[0] && data.places[0].id;

    if (placeId) {
      console.log('Resolved Google place', { textQuery, placeId });
      return placeId;
    }
  }

  throw new Error(`Place not found (queries: ${REVIEWS_PLACE_QUERIES.join(' | ')})`);
}

async function fetchGoogleReviews(env) {
  if (!env.GOOGLE_PLACES_API_KEY) {
    throw new Error('GOOGLE_PLACES_API_KEY is not set');
  }

  const placeId = await resolvePlaceId(env);
  const response = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=hu`, {
    headers: {
      'X-Goog-Api-Key': env.GOOGLE_PLACES_API_KEY,
      'X-Goog-FieldMask': 'rating,userRatingCount,googleMapsUri,reviews'
    }
  });

  if (!response.ok) {
    throw new Error(`Places details failed (${response.status}): ${await response.text()}`);
  }

  const place = await response.json();
  const reviews = (place.reviews || [])
    .map(review => {
      const textObj = review.originalText || review.text || {};
      const author = review.authorAttribution || {};

      return {
        source: 'google',
        author: shortenAuthorName(author.displayName),
        rating: Number(review.rating) || null,
        text: String(textObj.text || '').trim(),
        publishTime: review.publishTime || ''
      };
    })
    .filter(review => review.text && review.rating >= REVIEWS_MIN_RATING);

  return {
    summary: {
      rating: Number(place.rating) || null,
      count: Number(place.userRatingCount) || null,
      url: place.googleMapsUri || ''
    },
    reviews
  };
}

async function collectReviews(env) {
  const [google] = await Promise.allSettled([
    fetchGoogleReviews(env)
  ]);

  const sources = {};
  let reviews = [];

  for (const [name, result] of [['google', google]]) {
    if (result.status === 'fulfilled') {
      sources[name] = result.value.summary;
      reviews = reviews.concat(result.value.reviews);
    } else {
      console.error(`Reviews source failed: ${name}`, String(result.reason && result.reason.message ? result.reason.message : result.reason));
    }
  }

  reviews.sort((a, b) => String(b.publishTime).localeCompare(String(a.publishTime)));

  return {
    payload: {
      success: Object.keys(sources).length > 0,
      sources,
      reviews
    },
    complete: google.status === 'fulfilled'
  };
}

function reviewsResponse(body, maxAge, corsHeaders) {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAge}`,
      ...corsHeaders
    }
  });
}

async function handleReviews(request, env, ctx, corsHeaders) {
  const cache = caches.default;
  const cacheKey = new Request('https://api.napsugarkonyveles.hu/__cache/reviews-v2', { method: 'GET' });

  const cached = await cache.match(cacheKey);
  if (cached) {
    return reviewsResponse(await cached.text(), Number(cached.headers.get('X-Max-Age')) || REVIEWS_PARTIAL_CACHE_SECONDS, corsHeaders);
  }

  const { payload, complete } = await collectReviews(env);

  if (!payload.success) {
    throw new AppError('Az értékelések most nem érhetők el.', 502);
  }

  const body = JSON.stringify(payload);
  const maxAge = complete ? REVIEWS_CACHE_SECONDS : REVIEWS_PARTIAL_CACHE_SECONDS;

  ctx.waitUntil(cache.put(cacheKey, new Response(body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAge}`,
      'X-Max-Age': String(maxAge)
    }
  })));

  return reviewsResponse(body, maxAge, corsHeaders);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    const url = new URL(request.url);

    if (url.pathname === '/reviews') {
      if (request.method !== 'GET') {
        return json({ success: false, error: 'A metódus nem engedélyezett.' }, 405, corsHeaders);
      }

      try {
        return await handleReviews(request, env, ctx, corsHeaders);
      } catch (error) {
        const status = error instanceof AppError ? error.status : 500;
        console.error('Reviews endpoint error', {
          status,
          message: String(error && error.message ? error.message : error)
        });
        return json({ success: false, error: 'Az értékelések most nem érhetők el.' }, status, corsHeaders);
      }
    }

    const isContactPath = url.pathname === '/contact' || url.pathname === '/';
    if (!isContactPath) {
      return json({ success: false, error: 'Nem található.' }, 404, corsHeaders);
    }

    if (request.method !== 'POST') {
      return json({ success: false, error: 'A metódus nem engedélyezett.' }, 405, corsHeaders);
    }

    try {
      const rawPayload = await parseIncomingPayload(request);
      const payload = validatePayload(rawPayload);

      // Honeypot protection: silently accept bot-like traffic.
      if (payload.company) {
        return json({ success: true }, 200, corsHeaders);
      }

      const remoteIp = request.headers.get('CF-Connecting-IP') || '';
      const isTurnstileValid = await verifyTurnstile(payload.turnstileToken, remoteIp, env);

      if (!isTurnstileValid) {
        return json({ success: false, error: 'A captcha ellenőrzése sikertelen.' }, 400, corsHeaders);
      }

      await sendEmail(payload, env);

      return json({ success: true }, 200, corsHeaders);
    } catch (error) {
      const status = error instanceof AppError ? error.status : 500;
      const isServerError = status >= 500 && !(error instanceof AppError);

      console.error('Contact endpoint error', {
        status,
        message: String(error && error.message ? error.message : error)
      });

      return json(
        {
          success: false,
          error: isServerError ? 'Szerverhiba.' : String(error.message || 'Hibás kérés.'),
          details: env.NODE_ENV === 'development' ? String(error.message || error) : undefined
        },
        status,
        corsHeaders
      );
    }
  }
};
