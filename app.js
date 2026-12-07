// File start untuk hosting cPanel ("Setup Node.js App" / Passenger).
// Isi kolom "Application startup file" dengan: app.js
const app = require('./server');
app.listen(process.env.PORT || 3000);
