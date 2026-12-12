# QueueLess Hospital Management System (MES IMCC • Group 97)

A full-stack web application for **Queueless Hospital Management System** built with **HTML5, CSS3, JavaScript, Bootstrap 5, Node.js, Express.js, SQLite, and Firebase Cloud Messaging (FCM)**.

## Project Team
- **Pallavi Vijapure** (2601199) — Team Leader
- **Patil Prashant Balaji** (2601141) — Core Team Member
- **Internal Faculty Guide:** Nikita Tannu | **External Industry Guide:** Praneet Jaiswal

## Implemented Modules & Features
1. **Module 1: User Authentication & Patient Management**
   - Role-based authentication (Patient, Doctor, Admin) with JWT + HTTP-only cookies and bcrypt password hashing.
   - Patient registration, profile management, and appointment history.
2. **Module 2: Doctor & Appointment Management**
   - Department & doctor directory with live queue counts, schedules, and slot conflict prevention.
   - **Patient Cancellation with Confirmation:** Clicking Cancel prompts *"Are you sure you want to cancel this appointment?"* before cancelling and recalculating the queue.
3. **Module 3: Automated Token & Smart Queue Management**
   - Automatic unique token generation (`CARD-001`, `EMG-CARD-002`, etc.) and live queue sequence updates.
   - Doctor controls: Call Next Patient, Start Consultation, Complete Consultation, Mark No-Show.
4. **Module 4: Dynamic Queue Time Prediction & Emergency Priority**
   - Calculates estimated waiting times from each doctor's rolling completed consultation durations, current queue position, and active consultation elapsed time.
   - Emergency case registration (Critical / Urgent / High) reprioritizes the queue and notifies affected patients.
5. **Module 5: Smart Notification & Firebase Notification System**
   - Firebase Cloud Messaging (`firebase-admin` + `public/firebase-messaging-sw.js`) integration with structured FCM simulation + real-time Server-Sent Events (SSE) fallback when no service account credentials are provided.
   - Automatic booking confirmations, cancellation alerts, visit reminders, approaching-turn alerts (`<= 2` patients ahead or `<= 15 mins`), and queue delay notices.
6. **Module 6: Doctor & Admin Dashboards, SQLite Storage & Reports**
   - **Admin Live Queue Tracker:** Real-time headcount of how many people are in queue across the hospital and per doctor.
   - **Reports:** Daily, weekly, and monthly analytics with CSV export and print support.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser. The SQLite database (`data/queueless_hms.db`) is automatically initialized and seeded on first startup.

### Demo Accounts
- **Patient:** `aarav.sharma@patient.in` / `Patient@123`
- **Doctor:** `sneha.kulkarni@queueless.hospital` / `Doctor@123`
- **Admin:** `admin@queueless.hospital` / `Admin@123`

### Optional Live Firebase Configuration
Copy `.env.example` to `.env` and fill in `FIREBASE_SERVICE_ACCOUNT_PATH` (or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`) and `FIREBASE_WEB_*` keys to switch from local FCM simulation + SSE to live Google Firebase Cloud Messaging push delivery.

## Running Tests

```bash
npm test
```
