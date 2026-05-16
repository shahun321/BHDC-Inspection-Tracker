# Rig Inspection Tracker

A lightweight inspection tracking app for rig equipment and tools. It includes:

- Login-protected inspection entry and editing
- Public view access for inspection details, certificates, dashboard, and CSV reports
- Certificate uploads for each inspection record, supporting PDF, JPG, and PNG files
- Dashboard totals for valid, expiring, expired, active, and removed items
- Searchable inspection records
- Serial number is mandatory and unique for each equipment item
- Admin-only user management for creating users, editing roles/status, and resetting passwords
- Responsible department on each item, matched to user departments for targeted email alerts
- CSV reporting
- Daily recurring email alerts for active items that are expired or nearing expiry
- Alerts stop when an item is removed or renewed
- Expired items can be renewed with the equipment identity details carried forward

## Run

```powershell
npm start
```

Open `http://127.0.0.1:3000`.

Default login:

- Email: `admin@rig.local`
- Password: `ChangeMe123!`

After signing in as an admin, use the `Users` button in the top bar to manage accounts.

For production use, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before the first run so the default admin is created with your real credentials.

## Email Alerts

Configure SMTP with environment variables. Alert recipients are selected from active users in the same responsible department as the item:

```powershell
$env:ALERT_EMAILS="hse@example.com,maintenance@example.com"
$env:ALERT_DAYS_BEFORE="30"
$env:SMTP_HOST="smtp.example.com"
$env:SMTP_PORT="465"
$env:SMTP_SECURE="true"
$env:SMTP_USER="alerts@example.com"
$env:SMTP_PASS="your-password"
$env:SMTP_FROM="alerts@example.com"
npm start
```

The alert job runs when the server starts and then every hour. Each due item sends one email per day until its status is changed to `Removed` or the item is renewed.

## Data

Records are stored in `data/db.json`. Uploaded certificates are stored in `data/certificates`.

Keep the full `data` folder backed up if the tracker is used operationally.
