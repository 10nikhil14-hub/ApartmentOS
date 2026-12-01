# ApartmentOS

A chore and expenses app for a shared flat, with a space-crew theme. It runs as a Cloudflare Worker and you can install it on your phone as an app.

- **Tasks:** common-area days you pick yourself, bathroom rotations and garbage nights, with morning and evening push reminders.
- **Purchases:** shared costs split equally, a "who owes whom" list, and a Settle up button only the person who owes can press.
- **House tools:** sabotage alerts (clear when two people confirm the fix) and house meetings with anonymous votes.
- **3D flat:** crewmates go about their day. You can walk around yourself and see your housemates walk live. There's chat, and you can take the lift down to the street bins.

The names, rooms and schedule in the code are made up. Replace them with your own.

## Setup

You need Node 20+ and a Cloudflare account.

```bash
npm install
cp .dev.vars.example .dev.vars   # then fill in your codes and key
npx wrangler dev
```

1. **Housemates.** Put the names in `RESIDENTS` and the schedules in `src/reminders.js`. They also appear in `public/index.html` and `public/3d.html`.
2. **Login codes.** `HOUSE_CODES` is a JSON object of name → personal code. Each person logs in with their own code.
3. **Push keys.** Generate a key pair:

   ```bash
   node -e "const s=crypto.subtle;s.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(async k=>{console.log('VAPID_PRIVATE_JWK=\''+JSON.stringify(await s.exportKey('jwk',k.privateKey))+'\'');console.log('VAPID_PUBLIC_KEY='+Buffer.from(await s.exportKey('raw',k.publicKey)).toString('base64url'))})"
   ```

   Put the public key in `wrangler.jsonc` and the private one in `.dev.vars`.
4. **Deploy:**

   ```bash
   npx wrangler deploy --secrets-file .dev.vars
   ```

The house data (tasks, purchases and so on) lives in a Durable Object on your own Cloudflare account. None of it is in this repo.

## Sounds

The `public/sounds/` folder isn't included. If you want sound, add your own `entry.mp3`, `emergency.mp3`, `gali.mp3`, `arabic.mp3` and `music.mp3`. The app works without them.

## Tests

```bash
npm test
```

## Note

This is an unofficial fan project. It is not affiliated with or endorsed by Innersloth. It uses no game assets: the characters are drawn in code.
