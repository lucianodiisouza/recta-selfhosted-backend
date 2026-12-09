// Marca o e-mail do usuário de TESTE do Recta como verificado, usando o
// Firebase Admin SDK (service account do próprio backend). Necessário porque o
// middleware de auth exige `email_verified` em todas as rotas.
//
// Uso (a partir da pasta backend/):
//   RECTA_TEST_EMAIL=... RECTA_TEST_PASSWORD=... node verify-test-user.mjs
//
// Credenciais NUNCA ficam no código. A service account vem de
// GOOGLE_APPLICATION_CREDENTIALS (ou ./firebase-service-account.json local, fora do git).
//
// Depois, rode de novo o seed do app iOS para semear os dados.

import admin from 'firebase-admin';
import { readFileSync } from 'node:fs';

const EMAIL = process.env.RECTA_TEST_EMAIL;
const PASSWORD = process.env.RECTA_TEST_PASSWORD;

if (!EMAIL || !PASSWORD) {
  console.error('Defina RECTA_TEST_EMAIL e RECTA_TEST_PASSWORD no ambiente.');
  process.exit(1);
}

const credentialsPath =
  process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  new URL('./firebase-service-account.json', import.meta.url);

const serviceAccount = JSON.parse(readFileSync(credentialsPath, 'utf8'));

admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const auth = admin.auth();

let user;
try {
  user = await auth.getUserByEmail(EMAIL);
  console.log('• Usuário encontrado:', user.uid);
} catch {
  user = await auth.createUser({ email: EMAIL, password: PASSWORD, emailVerified: true });
  console.log('• Usuário criado:', user.uid);
}

if (!user.emailVerified) {
  await auth.updateUser(user.uid, { emailVerified: true });
  console.log('• E-mail marcado como verificado.');
} else {
  console.log('• E-mail já estava verificado.');
}

console.log('\n✅ Pronto. Agora rode o seed do app iOS (recta-ios/scripts/setup-test-user.sh).');
process.exit(0);
