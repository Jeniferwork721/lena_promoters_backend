const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const sslConfig = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined;

// Create connection pool
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASS || '',
  database: process.env.DB_NAME || 'lena_promoters_db',
  port: parseInt(process.env.DB_PORT || '3306', 10),
  waitForConnections: true,
  connectionLimit: parseInt(process.env.DB_POOL_LIMIT || '25', 10),
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  ssl: sslConfig,
});

/**
 * Automatically creates all tables and initial seed data if they do not exist.
 */
async function initializeDatabase() {
  let connection;
  const dbName = process.env.DB_NAME || 'lena_promoters_db';
  try {
    // 0. Ensure Database exists automatically
    const tempConn = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASS || '',
      port: parseInt(process.env.DB_PORT || '3306', 10),
      ssl: sslConfig,
    });
    await tempConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
    await tempConn.end();

    connection = await pool.getConnection();
    console.log('✅ Connected to MySQL Database:', dbName);

    // 1. Staff Users Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`staff_users\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`employee_id\` VARCHAR(50) NOT NULL UNIQUE,
        \`full_name\` VARCHAR(150) NOT NULL,
        \`email\` VARCHAR(150) NOT NULL UNIQUE,
        \`phone_number\` VARCHAR(25) NOT NULL,
        \`password_hash\` VARCHAR(255) NOT NULL,
        \`branch_location\` VARCHAR(120) NOT NULL DEFAULT 'Chennai - Tambaram Branch',
        \`role\` VARCHAR(50) NOT NULL DEFAULT 'STAFF',
        \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_staff_phone\` (\`phone_number\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Allow reusing office phone numbers of relieved (is_active = 0) employees by dropping UNIQUE on phone_number
    try {
      const [uniqIdx] = await connection.query("SHOW INDEX FROM `staff_users` WHERE Column_name = 'phone_number' AND Non_unique = 0");
      for (const idx of uniqIdx) {
        if (idx.Key_name && idx.Key_name !== 'PRIMARY') {
          await connection.query(`ALTER TABLE \`staff_users\` DROP INDEX \`${idx.Key_name}\``);
        }
      }
      const [phoneIdx] = await connection.query("SHOW INDEX FROM `staff_users` WHERE Key_name = 'idx_staff_phone'");
      if (phoneIdx.length === 0) {
        await connection.query('ALTER TABLE `staff_users` ADD INDEX `idx_staff_phone` (`phone_number`)');
      }
    } catch (_) {}

    // 1b. Ensure CRM Columns on staff_users (department, designation, permissions, team_id, plain_password)
    const criticalStaffCols = [
      { name: 'role', def: "VARCHAR(50) NOT NULL DEFAULT 'STAFF' AFTER `branch_location`" },
      { name: 'department', def: "VARCHAR(100) NULL AFTER `role`" },
      { name: 'designation', def: "VARCHAR(150) NULL AFTER `role`" },
      { name: 'permissions', def: "JSON NULL AFTER `department`" },
      { name: 'team_id', def: "INT NULL AFTER `role`" },
      { name: 'managed_teams', def: "JSON NULL AFTER `team_id`" },
      { name: 'must_change_password', def: "TINYINT(1) NOT NULL DEFAULT 0 AFTER `team_id`" },
      { name: 'plain_password', def: "VARCHAR(255) NULL AFTER `password_hash`" },
      { name: 'created_by', def: "INT NULL AFTER `must_change_password`" },
      { name: 'call_log_tracking_since', def: "DATETIME NULL" },
      { name: 'working_hours', def: "VARCHAR(100) NOT NULL DEFAULT '09:00 AM - 06:00 PM' AFTER `branch_location`" },
      { name: 'personal_email', def: "VARCHAR(150) NULL AFTER `email`" },
      { name: 'aadhar_no', def: "VARCHAR(50) NULL" },
      { name: 'aadhar_doc', def: "VARCHAR(255) NULL" },
      { name: 'pan_no', def: "VARCHAR(50) NULL" },
      { name: 'pan_doc', def: "VARCHAR(255) NULL" },
      { name: 'acting_delegate_id', def: "INT NULL" },
      { name: 'acting_delegate_name', def: "VARCHAR(150) NULL" },
      { name: 'acting_delegate_until', def: "DATE NULL" },
      { name: 'leave_team_type', def: "VARCHAR(20) NULL" },
    ];
    for (const col of criticalStaffCols) {
      try {
        const [c] = await connection.query(`SHOW COLUMNS FROM \`staff_users\` LIKE '${col.name}'`);
        if (c.length === 0) {
          await connection.query(`ALTER TABLE \`staff_users\` ADD COLUMN \`${col.name}\` ${col.def}`);
          console.log(`✅ [DB Migration] Added column '${col.name}' to 'staff_users'`);
        }
      } catch (err) {
        console.warn(`[DB Migration] Column '${col.name}' check/add warning:`, err.message);
      }
    }

    // 2. OTP Codes Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`otp_codes\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`phone_or_email\` VARCHAR(150) NOT NULL,
        \`otp\` VARCHAR(10) NOT NULL,
        \`purpose\` VARCHAR(50) NOT NULL DEFAULT 'LOGIN',
        \`is_used\` TINYINT(1) NOT NULL DEFAULT 0,
        \`expires_at\` TIMESTAMP NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_otp_lookup\` (\`phone_or_email\`, \`otp\`, \`is_used\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 3. Properties Table (Master Entity for Properties & Layouts)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`properties\` (
        \`id\` VARCHAR(50) PRIMARY KEY,
        \`title\` VARCHAR(200) NOT NULL,
        \`location\` VARCHAR(150) NOT NULL,
        \`city\` VARCHAR(100) NOT NULL,
        \`price_starting\` VARCHAR(50) NOT NULL,
        \`price_per_cent\` DECIMAL(12,2) NULL,
        \`price_unit\` VARCHAR(20) NOT NULL DEFAULT 'cent',
        \`price_per_sqft\` VARCHAR(50) NOT NULL,
        \`plot_sizes\` VARCHAR(100) NOT NULL,
        \`approval\` VARCHAR(150) NOT NULL,
        \`rera_number\` VARCHAR(150) NOT NULL,
        \`category\` VARCHAR(100) NOT NULL DEFAULT 'Villa Plots',
        \`image_path\` TEXT NOT NULL,
        \`images\` JSON NULL,
        \`amenities\` JSON NULL,
        \`offers\` JSON NULL,
        \`plot_min\` DECIMAL(8,2) NULL,
        \`plot_max\` DECIMAL(8,2) NULL,
        \`budget_min\` DECIMAL(12,2) NULL,
        \`budget_max\` DECIMAL(12,2) NULL,
        \`total_plots\` INT NULL DEFAULT 0,
        \`available_plots\` INT NULL DEFAULT 0,
        \`corner_plots\` TINYINT(1) NOT NULL DEFAULT 0,
        \`pdf_url\` TEXT NULL,
        \`note\` TEXT NULL,
        \`ongoing\` TINYINT(1) NOT NULL DEFAULT 1,
        \`active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`is_featured\` TINYINT(1) NOT NULL DEFAULT 0,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_prop_title\` (\`title\`),
        INDEX \`idx_prop_ongoing\` (\`ongoing\`, \`active\`),
        INDEX \`idx_prop_city\` (\`city\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 3b. Ensure all layout columns exist on properties table (safe dynamic migration)
    const propertyMigrations = [
      { name: 'images', type: 'JSON NULL AFTER \`image_path\`' },
      { name: 'price_per_cent', type: 'DECIMAL(12,2) NULL' },
      { name: 'price_unit', type: "VARCHAR(20) NOT NULL DEFAULT 'cent'" },
      { name: 'offers', type: 'JSON NULL' },
      { name: 'plot_min', type: 'DECIMAL(8,2) NULL' },
      { name: 'plot_max', type: 'DECIMAL(8,2) NULL' },
      { name: 'budget_min', type: 'DECIMAL(12,2) NULL' },
      { name: 'budget_max', type: 'DECIMAL(12,2) NULL' },
      { name: 'total_plots', type: 'INT NULL DEFAULT 0' },
      { name: 'available_plots', type: 'INT NULL DEFAULT 0' },
      { name: 'corner_plots', type: 'TINYINT(1) NOT NULL DEFAULT 0' },
      { name: 'pdf_url', type: 'TEXT NULL' },
      { name: 'note', type: 'TEXT NULL' },
      { name: 'ongoing', type: 'TINYINT(1) NOT NULL DEFAULT 1' },
      { name: 'active', type: 'TINYINT(1) NOT NULL DEFAULT 1' },
    ];
    for (const col of propertyMigrations) {
      try {
        await connection.query(`ALTER TABLE \`properties\` ADD COLUMN \`${col.name}\` ${col.type};`);
      } catch (err) {
        if (!err.message.includes('Duplicate column name')) {
          console.warn(`[Properties Migration] Notice on ${col.name}:`, err.message);
        }
      }
    }

    // 3c. Unify layouts into properties: migrate existing layouts table if present, then maintain transparent view
    try {
      const [tableCheck] = await connection.query("SHOW FULL TABLES LIKE 'layouts'");
      if (tableCheck && tableCheck.length > 0 && Object.values(tableCheck[0])[1] === 'BASE TABLE') {
        await connection.query(`
          INSERT INTO \`properties\` (
            \`id\`, \`title\`, \`location\`, \`city\`, \`price_starting\`, \`price_per_cent\`, \`price_unit\`,
            \`offers\`, \`category\`, \`plot_sizes\`, \`plot_min\`, \`plot_max\`, \`budget_min\`, \`budget_max\`,
            \`total_plots\`, \`available_plots\`, \`corner_plots\`, \`pdf_url\`, \`note\`, \`ongoing\`, \`active\`,
            \`image_path\`, \`approval\`, \`price_per_sqft\`
          )
          SELECT
            \`id\`, \`name\`, \`location\`, \`location\`,
            CONCAT('₹', FORMAT(\`price_per_cent\`, 0), ' / ', \`price_unit\`),
            \`price_per_cent\`, \`price_unit\`, \`offers\`, \`property_type\`, 'Residential Plots',
            \`plot_min\`, \`plot_max\`, \`budget_min\`, \`budget_max\`,
            \`total_plots\`, \`available_plots\`, \`corner_plots\`, \`pdf_url\`, \`note\`, \`ongoing\`, \`active\`,
            'https://images.unsplash.com/photo-1500382017468-9049fed747ef?auto=format&fit=crop&w=1200&q=80',
            'DTCP Approved',
            CONCAT('₹', ROUND(\`price_per_cent\` / 435.6), ' / sq.ft')
          FROM \`layouts\`
          ON DUPLICATE KEY UPDATE
            \`price_per_cent\` = VALUES(\`price_per_cent\`),
            \`offers\` = VALUES(\`offers\`),
            \`total_plots\` = VALUES(\`total_plots\`),
            \`available_plots\` = VALUES(\`available_plots\`),
            \`corner_plots\` = VALUES(\`corner_plots\`),
            \`pdf_url\` = VALUES(\`pdf_url\`),
            \`note\` = VALUES(\`note\`),
            \`ongoing\` = VALUES(\`ongoing\`),
            \`active\` = VALUES(\`active\`);
        `);
        await connection.query("DROP TABLE IF EXISTS \`layouts\`");
      }

      await connection.query(`
        CREATE OR REPLACE VIEW \`layouts\` AS
        SELECT
          \`id\`,
          \`title\` AS \`name\`,
          \`location\`,
          \`city\`,
          \`price_per_cent\`,
          \`price_unit\`,
          \`offers\`,
          \`category\` AS \`property_type\`,
          \`plot_min\`,
          \`plot_max\`,
          \`budget_min\`,
          \`budget_max\`,
          \`total_plots\`,
          \`available_plots\`,
          \`corner_plots\`,
          \`pdf_url\`,
          \`note\`,
          \`ongoing\`,
          \`active\`,
          \`image_path\`,
          \`images\`,
          \`amenities\`,
          \`is_featured\`,
          \`created_at\`,
          \`updated_at\`
        FROM \`properties\`;
      `);
      console.log('🏛️ Unified properties and layouts master view verified');
    } catch (e) {
      console.warn('Notice on layouts view unification:', e.message);
    }

    // 4. Lucky Draw Schemes Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`lucky_draw_schemes\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`scheme_name\` VARCHAR(150) NOT NULL,
        \`entry_fee\` DECIMAL(10,2) NOT NULL DEFAULT 500.00,
        \`bumper_prize\` VARCHAR(255) NOT NULL DEFAULT 'DTCP Approved Land',
        \`assured_gift\` VARCHAR(255) NOT NULL DEFAULT 'Guaranteed ₹500 Worth Gift',
        \`terms_summary\` TEXT,
        \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 5. Lucky Draw Coupons Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`lucky_draw_coupons\` (
        \`id\` VARCHAR(60) PRIMARY KEY,
        \`coupon_number\` VARCHAR(50) NOT NULL UNIQUE,
        \`customer_name\` VARCHAR(150) NOT NULL,
        \`date_of_birth\` DATE NOT NULL,
        \`phone_number\` VARCHAR(25) NOT NULL,
        \`address\` TEXT NOT NULL,
        \`referred_by\` VARCHAR(150) NULL,
        \`entry_fee\` DECIMAL(10,2) NOT NULL DEFAULT 500.00,
        \`status\` ENUM('PENDING_STAFF_VERIFICATION', 'VERIFIED_AND_PAID', 'WINNER_ANNOUNCED') NOT NULL DEFAULT 'PENDING_STAFF_VERIFICATION',
        \`staff_name\` VARCHAR(150) NULL,
        \`staff_id\` VARCHAR(50) NULL,
        \`payment_trans_id\` VARCHAR(120) NULL,
        \`payment_mode\` VARCHAR(80) NULL,
        \`payment_screenshot_name\` VARCHAR(255) NULL,
        \`payment_screenshot_url\` VARCHAR(500) NULL,
        \`verified_at\` DATETIME NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_coupon_number\` (\`coupon_number\`),
        INDEX \`idx_coupon_phone\` (\`phone_number\`),
        INDEX \`idx_coupon_status\` (\`status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 6. Site Visits Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`site_visits\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`property_id\` VARCHAR(50) NULL,
        \`property_title\` VARCHAR(200) NOT NULL,
        \`customer_name\` VARCHAR(150) NOT NULL,
        \`phone_number\` VARCHAR(25) NOT NULL,
        \`visit_date\` DATE NOT NULL,
        \`time_slot\` VARCHAR(50) NOT NULL,
        \`pickup_required\` TINYINT(1) NOT NULL DEFAULT 0,
        \`pickup_address\` TEXT NULL,
        \`driver_name\` VARCHAR(100) NULL,
        \`vehicle_no\` VARCHAR(50) NULL,
        \`status\` ENUM('SCHEDULED', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'SCHEDULED',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 7. Customers Table (For Investor & Customer Profile View - No Password Required)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`customers\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`full_name\` VARCHAR(150) NOT NULL,
        \`phone_number\` VARCHAR(25) NOT NULL UNIQUE,
        \`email\` VARCHAR(150) NULL,
        \`password_hash\` VARCHAR(255) NULL,
        \`address\` TEXT NULL,
        \`referred_by\` VARCHAR(150) NULL,
        \`date_of_birth\` DATE NULL,
        \`alternative_phone\` VARCHAR(25) NULL,
        \`marital_status\` VARCHAR(20) NULL,
        \`marriage_date\` DATE NULL,
        \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_cust_phone\` (\`phone_number\`),
        INDEX \`idx_cust_email\` (\`email\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Ensure address, date_of_birth, and referred_by columns exist on existing tables
    try {
      // Ensure role column on staff_users is VARCHAR(50) to support all web app roles (STAFF, ADMIN, MANAGER, SUPER_ADMIN, TELECALLER, etc.)
      const [roleCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'role'");
      if (roleCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `role` VARCHAR(50) NOT NULL DEFAULT 'STAFF' AFTER `branch_location`");
      } else if (roleCol[0].Type && roleCol[0].Type.toLowerCase().startsWith('enum')) {
        await connection.query("ALTER TABLE `staff_users` MODIFY COLUMN `role` VARCHAR(50) NOT NULL DEFAULT 'STAFF'");
      }

      const [refVisitCol] = await connection.query('SHOW COLUMNS FROM `site_visits` LIKE "referred_by"');
      if (refVisitCol.length === 0) {
        await connection.query('ALTER TABLE `site_visits` ADD COLUMN `referred_by` VARCHAR(150) DEFAULT "Direct Company Referral" AFTER `pickup_address`');
      }
      const [addrCol] = await connection.query('SHOW COLUMNS FROM `customers` LIKE "address"');
      if (addrCol.length === 0) {
        await connection.query('ALTER TABLE `customers` ADD COLUMN `address` TEXT NULL AFTER `email`');
      }
      const [refCustCol] = await connection.query('SHOW COLUMNS FROM `customers` LIKE "referred_by"');
      if (refCustCol.length === 0) {
        await connection.query('ALTER TABLE `customers` ADD COLUMN `referred_by` VARCHAR(150) NULL AFTER `address`');
      }
      const [dobCol] = await connection.query('SHOW COLUMNS FROM `customers` LIKE "date_of_birth"');
      if (dobCol.length === 0) {
        await connection.query('ALTER TABLE `customers` ADD COLUMN `date_of_birth` DATE NULL AFTER `referred_by`');
      }
      const [refCouponCol] = await connection.query('SHOW COLUMNS FROM `lucky_draw_coupons` LIKE "referred_by"');
      if (refCouponCol.length === 0) {
        await connection.query('ALTER TABLE `lucky_draw_coupons` ADD COLUMN `referred_by` VARCHAR(150) NULL AFTER `address`');
      }
      const [emailCouponCol] = await connection.query('SHOW COLUMNS FROM `lucky_draw_coupons` LIKE "email"');
      if (emailCouponCol.length === 0) {
        await connection.query('ALTER TABLE `lucky_draw_coupons` ADD COLUMN `email` VARCHAR(150) NULL AFTER `phone_number`');
      }
      const [appPhoneCol] = await connection.query('SHOW COLUMNS FROM `lucky_draw_coupons` LIKE "applicant_phone"');
      if (appPhoneCol.length === 0) {
        await connection.query('ALTER TABLE `lucky_draw_coupons` ADD COLUMN `applicant_phone` VARCHAR(25) NULL AFTER `referred_by`');
      }

      // Extended customer profile KYC & preferences columns
      const extendedCols = [
        { name: 'street', type: 'TEXT NULL' },
        { name: 'landmark', type: 'VARCHAR(255) NULL' },
        { name: 'city', type: 'VARCHAR(100) NULL' },
        { name: 'pincode', type: 'VARCHAR(20) NULL' },
        { name: 'aadhar_number', type: 'VARCHAR(30) NULL' },
        { name: 'pan_number', type: 'VARCHAR(30) NULL' },
        { name: 'nominee_name', type: 'VARCHAR(150) NULL' },
        { name: 'dream_land_size', type: 'VARCHAR(100) NULL' },
        { name: 'occupation', type: 'VARCHAR(100) NULL' },
        { name: 'profile_pic', type: 'TEXT NULL' },
        { name: 'alternative_phone', type: 'VARCHAR(25) NULL' },
        { name: 'marital_status', type: 'VARCHAR(20) NULL' },
        { name: 'marriage_date', type: 'VARCHAR(50) NULL' },
        { name: 'password_hash', type: 'VARCHAR(255) NULL' },
      ];
      for (const col of extendedCols) {
        const [exists] = await connection.query(`SHOW COLUMNS FROM \`customers\` LIKE "${col.name}"`);
        if (exists.length === 0) {
          await connection.query(`ALTER TABLE \`customers\` ADD COLUMN \`${col.name}\` ${col.type}`);
        }
      }

      // Safely ensure marriage_date supports optional time (HH:MM)
      try {
        await connection.query('ALTER TABLE `customers` MODIFY COLUMN `marriage_date` VARCHAR(50) NULL');
      } catch (_) {}

      // Enforce unique constraints on customer phone & email
      try {
        await connection.query('ALTER TABLE `customers` ADD UNIQUE INDEX `uniq_cust_email` (`email`)');
      } catch (_) {}
      try {
        await connection.query('ALTER TABLE `customers` ADD UNIQUE INDEX `uniq_cust_phone` (`phone_number`)');
      } catch (_) {}
    } catch (_) {}

    // 8. Refresh Tokens Table (For Secure Long-Lived Sessions with Auto-Refresh)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`refresh_tokens\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`user_type\` ENUM('STAFF', 'CUSTOMER') NOT NULL DEFAULT 'STAFF',
        \`user_id\` INT NOT NULL,
        \`token\` VARCHAR(500) NOT NULL,
        \`expires_at\` TIMESTAMP NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_refresh_token\` (\`token\`(255)),
        INDEX \`idx_user_lookup\` (\`user_type\`, \`user_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 9. Branches Table (Official Lena Promoters Office Locations)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`branches\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`branch_name\` VARCHAR(150) NOT NULL UNIQUE,
        \`address\` TEXT NOT NULL,
        \`city\` VARCHAR(100) NOT NULL,
        \`pincode\` VARCHAR(20) NULL,
        \`phone\` VARCHAR(100) NULL,
        \`is_head_office\` TINYINT(1) NOT NULL DEFAULT 0,
        \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_branch_city\` (\`city\`),
        INDEX \`idx_branch_active\` (\`is_active\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Seed Official Branches
    const officialBranches = [
      {
        name: 'Karaikudi – Head Office',
        address: 'No. 49/3, Keelamel Street, Soodamanipuram, 100 Ft Road, Karaikudi – 630002',
        city: 'Karaikudi',
        pincode: '630002',
        phone: '8148148140 / 8148748140',
        isHeadOffice: 1,
      },
      {
        name: 'Coimbatore Branch',
        address: 'First Floor, Brookfields Mall, Sukrawar Pettai, Ram Nagar, Coimbatore – 641001',
        city: 'Coimbatore',
        pincode: '641001',
        phone: '8148481474',
        isHeadOffice: 0,
      },
      {
        name: 'Sivagangai Branch',
        address: 'Collector Office Road, Kanjirangal, Sivaganga – 630561',
        city: 'Sivaganga',
        pincode: '630561',
        phone: '8148448140',
        isHeadOffice: 0,
      },
      {
        name: 'Pudukkottai Branch',
        address: 'No. 5630, South 4th Street, AMR Building, Pudukkottai – 622001',
        city: 'Pudukkottai',
        pincode: '622001',
        phone: '8148108140',
        isHeadOffice: 0,
      },
      {
        name: 'Dubai Branch',
        address: 'BMI Building, Bank Road, Bur Dubai, Dubai',
        city: 'Dubai',
        pincode: '',
        phone: '',
        isHeadOffice: 0,
      },
    ];

    for (const b of officialBranches) {
      await connection.query(
        `INSERT INTO \`branches\` (\`branch_name\`, \`address\`, \`city\`, \`pincode\`, \`phone\`, \`is_head_office\`, \`is_active\`)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE 
           \`address\` = VALUES(\`address\`),
           \`city\` = VALUES(\`city\`),
           \`pincode\` = VALUES(\`pincode\`),
           \`phone\` = VALUES(\`phone\`),
           \`is_head_office\` = VALUES(\`is_head_office\`),
           \`is_active\` = 1`,
        [b.name, b.address, b.city, b.pincode, b.phone, b.isHeadOffice]
      );
    }
    console.log('🏛️ Synced 5 official Lena Promoters branches to DB');

    // Ensure official Lena Promoters Company Profile in staff_users for direct referrals
    await connection.query(
      "INSERT INTO `staff_users` (`employee_id`, `full_name`, `email`, `phone_number`, `password_hash`, `branch_location`, `role`, `is_active`) " +
      "VALUES ('LP-COMPANY', 'Lena Promoters (Company Direct)', 'info@lenapromoters.com', '+919999999999', '$2a$10$wK1.V/f8Qe550c.8p6g8mOs.aQYg.l1wFp30yYF3bC6Xq7v4vL0re', 'Karaikudi – Head Office', 'ADMIN', 1) " +
      "ON DUPLICATE KEY UPDATE `full_name` = 'Lena Promoters (Company Direct)', `branch_location` = 'Karaikudi – Head Office', `is_active` = 1"
    );
    console.log('🏢 [DB Seed] Synced official Company Profile (LP-COMPANY) to DB');

    // Ensure official Admin (MD - Subaramanian) account in staff_users
    // Default password 'Adminlena$01'
    try {
      await connection.query(`
        INSERT INTO \`staff_users\` (\`employee_id\`, \`full_name\`, \`email\`, \`phone_number\`, \`password_hash\`, \`plain_password\`, \`branch_location\`, \`role\`, \`department\`, \`designation\`, \`permissions\`, \`is_active\`)
        VALUES ('LP-MD-01', 'Subaramanian', 'subaramanian@lenapromoters.com', '9999999999', '$2a$10$st7JH5sCNNCmQ.Imr334AO1ps9PMae48S20eDNHYiW0kXMb/1.BsG', 'Adminlena$01', 'Karaikudi – Head Office', 'ADMIN', 'Management', 'Managing Director', '["*"]', 1)
        ON DUPLICATE KEY UPDATE
          \`full_name\` = 'Subaramanian',
          \`email\` = 'subaramanian@lenapromoters.com',
          \`password_hash\` = '$2a$10$st7JH5sCNNCmQ.Imr334AO1ps9PMae48S20eDNHYiW0kXMb/1.BsG',
          \`plain_password\` = 'Adminlena$01',
          \`role\` = 'ADMIN',
          \`designation\` = 'Managing Director',
          \`department\` = 'Management',
          \`permissions\` = '["*"]',
          \`is_active\` = 1
      `);
    } catch (adminErr) {
      console.warn('[DB Seed] Admin MD sync error:', adminErr.message);
    }

    // In case there was any previous record with 'md@lenapromoters.com' or 'subramanian@lenapromoters.com', update it to 'subaramanian@lenapromoters.com'
    try {
      await connection.query("UPDATE `staff_users` SET `email` = 'subaramanian@lenapromoters.com', `full_name` = 'Subaramanian', `password_hash` = '$2a$10$st7JH5sCNNCmQ.Imr334AO1ps9PMae48S20eDNHYiW0kXMb/1.BsG', `plain_password` = 'Adminlena$01' WHERE `email` IN ('md@lenapromoters.com', 'subramanian@lenapromoters.com', 'subaramanian@lenapromoters.com')");
    } catch (_) {}

    // Remove lenacommunications email from staff_users
    try {
      await connection.query("DELETE FROM `staff_users` WHERE `email` LIKE '%lenacommunications%'");
      console.log('🗑️ Removed lenacommunications from staff_users');
    } catch (_) {}

    console.log('👤 [DB Seed] Verified Admin/MD account (subaramanian@lenapromoters.com) with Adminlena$01 password in DB');

    // Note: Default mock customer and staff seeds removed to maintain production cleanliness.
    // Live accounts are managed via registration and direct database administration.

    // Clean up old sample properties if present
    await connection.query("DELETE FROM `properties` WHERE `id` IN ('lp-01', 'lp-02', 'lp-03', 'lp-04')");

    // Sync 31 Official Lena Promoters Ongoing Layout Projects
    const defaultLandImage = 'https://images.unsplash.com/photo-1500382017468-9049fed747ef?auto=format&fit=crop&w=1200&q=80';

    const ongoingProjects = [
      // 1. Karaikudi Layouts (17)
      { id: 'lp-kkd-01', title: "Lena's Annamalaiyar Nagar", location: 'Kanadukathan', city: 'Karaikudi', priceStarting: '₹5,00,000 / cent', pricePerSqFt: '₹1,148 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 1 },
      { id: 'lp-kkd-02', title: "Lena's Meenatchi Farm", location: 'Devakottai', city: 'Karaikudi', priceStarting: '₹35,000 / cent', pricePerSqFt: '₹80 / sq.ft', plotSizes: 'Farm Land', approval: 'Clear Title Deeds', category: 'Farm Lands', isFeatured: 0 },
      { id: 'lp-kkd-03', title: "Lena's Metro City", location: 'Kallal', city: 'Karaikudi', priceStarting: '₹3,50,000 / cent', pricePerSqFt: '₹804 / sq.ft', plotSizes: 'Township Plots', approval: 'DTCP Approved', category: 'Gated Township', isFeatured: 1 },
      { id: 'lp-kkd-04', title: "Lena's MS Nagar", location: 'Kallal', city: 'Karaikudi', priceStarting: '₹1,50,000 / cent', pricePerSqFt: '₹344 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-05', title: "Lena's Roja Avenue", location: 'Vettaikaranpatti', city: 'Karaikudi', priceStarting: '₹2,00,000 / cent', pricePerSqFt: '₹459 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-06', title: "Lena's SA Nagar", location: 'Kundrakudi', city: 'Karaikudi', priceStarting: '₹4,00,000 / cent', pricePerSqFt: '₹918 / sq.ft', plotSizes: 'Premium Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 1 },
      { id: 'lp-kkd-07', title: "Lena's Sona Nagar", location: 'Kallal', city: 'Karaikudi', priceStarting: '₹1,50,000 / cent', pricePerSqFt: '₹344 / sq.ft', plotSizes: 'Plots Available', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-08', title: "Lena's Sri Sai Nagar", location: 'Aaravayal', city: 'Karaikudi', priceStarting: '₹3,50,000 / cent', pricePerSqFt: '₹804 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-09', title: "Lena's Swathi Nagar", location: 'Aaravayal', city: 'Karaikudi', priceStarting: '₹4,50,000 / cent', pricePerSqFt: '₹1,033 / sq.ft', plotSizes: 'Premium Villa Plots', approval: 'DTCP & RERA Approved', category: 'Villa Plots', isFeatured: 1 },
      { id: 'lp-kkd-10', title: "Lena's Singapore City", location: 'Thirukalapatti', city: 'Karaikudi', priceStarting: '₹3,00,000 / cent', pricePerSqFt: '₹689 / sq.ft', plotSizes: 'Integrated Township', approval: 'DTCP Approved', category: 'Gated Township', isFeatured: 1 },
      { id: 'lp-kkd-11', title: "Lena's Arpudha Nagar", location: 'Kambanur', city: 'Karaikudi', priceStarting: '₹2,00,000 / cent', pricePerSqFt: '₹459 / sq.ft', plotSizes: 'Plots Available', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-12', title: "Lena's Royal Apple Garden", location: 'Nachiyarpuram', city: 'Karaikudi', priceStarting: '₹2,00,000 / cent', pricePerSqFt: '₹459 / sq.ft', plotSizes: 'Garden Layout', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-13', title: "Lena's Annai Nagar", location: 'Koothalur', city: 'Karaikudi', priceStarting: '₹3,00,000 / cent', pricePerSqFt: '₹689 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-14', title: "Lena's Anandham Nagar", location: 'Sangarapathi Kottai', city: 'Karaikudi', priceStarting: '₹4,50,000 / cent', pricePerSqFt: '₹1,033 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 1 },
      { id: 'lp-kkd-15', title: "Lena's Habibi Dubai Empire", location: 'Sevarakottai', city: 'Karaikudi', priceStarting: '₹3,50,000 / cent', pricePerSqFt: '₹804 / sq.ft', plotSizes: 'Grand Township', approval: 'DTCP & RERA Approved', category: 'Gated Township', isFeatured: 1 },
      { id: 'lp-kkd-16', title: "Lena's Sivaram Nagar", location: 'S.V Mangalam', city: 'Karaikudi', priceStarting: '₹2,50,000 / cent', pricePerSqFt: '₹574 / sq.ft', plotSizes: 'Plots Available', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-kkd-17', title: "Lena's RVS Nagar", location: 'Nemam', city: 'Karaikudi', priceStarting: '₹4,00,000 / cent', pricePerSqFt: '₹918 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 0 },

      // 2. Coimbatore Layouts (6)
      { id: 'lp-cbe-01', title: "Lena's Sindhu Nagar", location: 'Veerapandi Pirivu', city: 'Coimbatore', priceStarting: '₹5,50,000 / cent', pricePerSqFt: '₹1,263 / sq.ft', plotSizes: 'Villa Plots', approval: 'DTCP & RERA Approved', category: 'Villa Plots', isFeatured: 1 },
      { id: 'lp-cbe-02', title: "Lena's SVPR Grand", location: 'Karamadai (Vijayanagram)', city: 'Coimbatore', priceStarting: '₹6,00,000 / cent', pricePerSqFt: '₹1,377 / sq.ft', plotSizes: 'Gated Township', approval: 'DTCP & RERA Approved', category: 'Gated Township', isFeatured: 1 },
      { id: 'lp-cbe-03', title: "Lena's Nakshatra Nagar", location: 'Karamadai (Vijayanagram)', city: 'Coimbatore', priceStarting: '₹8,00,000 / cent', pricePerSqFt: '₹1,837 / sq.ft', plotSizes: 'Luxury Villa Plots', approval: 'DTCP & RERA Approved', category: 'Villa Plots', isFeatured: 1 },
      { id: 'lp-cbe-04', title: "Lena's Vetri Nagar", location: 'Sulur (Karanampettai)', city: 'Coimbatore', priceStarting: '₹6,00,000 / cent', pricePerSqFt: '₹1,377 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-cbe-05', title: "Lena's Ashwin Nagar", location: 'Annur', city: 'Coimbatore', priceStarting: '₹8,00,000 / cent', pricePerSqFt: '₹1,837 / sq.ft', plotSizes: 'Premium Layout', approval: 'DTCP & RERA Approved', category: 'Villa Plots', isFeatured: 0 },
      { id: 'lp-cbe-06', title: "Lena's Ancia Farms", location: 'Mettupalayam', city: 'Coimbatore', priceStarting: '₹3,00,000 / cent', pricePerSqFt: '₹689 / sq.ft', plotSizes: 'Farm Lands', approval: 'Clear Title Deeds', category: 'Farm Lands', isFeatured: 0 },

      // 3. Sivagangai Layouts (5)
      { id: 'lp-svg-01', title: "Lena's Ram Nagar", location: 'Sivagangai', city: 'Sivagangai', priceStarting: '₹2,50,000 / cent', pricePerSqFt: '₹574 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-svg-02', title: "Lena's Shanmuga Avenue", location: 'Thirumanjolai', city: 'Sivagangai', priceStarting: '₹4,00,000 / cent', pricePerSqFt: '₹918 / sq.ft', plotSizes: 'Villa Plots', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 1 },
      { id: 'lp-svg-03', title: "Lena's Chithambaram Farms", location: 'Sivagangai', city: 'Sivagangai', priceStarting: '₹35,000 / cent', pricePerSqFt: '₹80 / sq.ft', plotSizes: 'Farm Lands', approval: 'Clear Title Deeds', category: 'Farm Lands', isFeatured: 0 },
      { id: 'lp-svg-04', title: "Lena's Crown Nachiyar Avenue", location: 'Puduppatti', city: 'Sivagangai', priceStarting: '₹2,50,000 / cent', pricePerSqFt: '₹574 / sq.ft', plotSizes: 'Plots Available', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-svg-05', title: "Lena's Senthur Garden", location: 'Solapuram', city: 'Sivagangai', priceStarting: '₹5,00,000 / cent', pricePerSqFt: '₹1,148 / sq.ft', plotSizes: 'Garden Layout', approval: 'DTCP & RERA Approved', category: 'Layout Plots', isFeatured: 1 },

      // 4. Pudukkottai Layouts (2)
      { id: 'lp-pdk-01', title: "Lena's Vetri Nagar", location: 'Lena Vilakku', city: 'Pudukkottai', priceStarting: '₹1,10,000 / cent', pricePerSqFt: '₹253 / sq.ft', plotSizes: 'Residential Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },
      { id: 'lp-pdk-02', title: "Lena's Eswaran Nagar", location: 'Pudukkottai', city: 'Pudukkottai', priceStarting: '₹1,50,000 / cent', pricePerSqFt: '₹344 / sq.ft', plotSizes: 'Plots Available', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 0 },

      // 5. Madurai Layouts (1)
      { id: 'lp-mdu-01', title: "Lena's Velavan Nagar", location: 'Kariyapatti', city: 'Madurai', priceStarting: '₹4,00,000 / plot', pricePerSqFt: '₹4,00,000 / plot', plotSizes: 'Individual Plots', approval: 'DTCP Approved', category: 'Layout Plots', isFeatured: 1 },
    ];

    for (const p of ongoingProjects) {
      const amenities = p.category === 'Farm Lands'
        ? JSON.stringify(["Sweet Ground Water", "Clear Title Deeds", "Fencing", "Road Access"])
        : p.category === 'Gated Township'
          ? JSON.stringify(["Grand Entrance Arch", "24/7 Security", "Solar Street Lights", "Tar Road", "Children Play Area", "Immediate Registration"])
          : JSON.stringify(["40ft Tar Road", "Sweet Ground Water", "Clear Parent Deeds", "Electricity Facility", "Immediate Registration"]);

      const numPrice = parseFloat(String(p.priceStarting).replace(/[^\d.]/g, '')) || 0;
      const unit = String(p.priceStarting).includes('plot') ? 'plot' : 'cent';

      let layoutOffers = ['Document Free', '50% Offer', 'Bank Loan', 'Plot With Rent'];
      let note = '';
      let pdfUrl = null;
      let cornerPlot = 0;
      let totalPlots = 30;
      let availPlots = 10;
      let pMin = 2.0;
      let pMax = 6.0;

      if (p.title.includes('Swathi Nagar')) {
        layoutOffers = ['10 Sq Ft 10 Gold & Silver Coin Free', 'Document Free', 'Bank Loan', 'Plot With Rent', '75% Offer'];
        note = 'DTCP approved. Gated villa community.';
        pdfUrl = '/layouts/swathi-nagar.pdf';
        totalPlots = 24;
        availPlots = 6;
        pMin = 3.05;
        pMax = 12.27;
      } else if (p.title.includes('Vetri Nagar')) {
        layoutOffers = ['Document Free', '50% Offer', '5,000 Scheme', 'Plot With Rent'];
        note = 'DTCP & RERA Approved residential layout.';
        cornerPlot = 1;
        totalPlots = 40;
        availPlots = 12;
      } else if (p.title.includes('Metro City')) {
        layoutOffers = ['Document Free', '50% Offer', '10 Sq Ft 10 Gold & Silver Coin Free', 'Bank Loan', 'Plot With Rent'];
        note = 'Gated township layout with 40ft roads.';
        totalPlots = 50;
        availPlots = 18;
      } else if (p.title.includes('Ram Nagar')) {
        layoutOffers = ['Buy 2 Get 1 Free', '50% Offer', 'Bank Loan', 'Plot With Rent'];
      } else if (p.title.includes('Annamalaiyar')) {
        layoutOffers = ['Bank Loan', 'Plot With Rent'];
        totalPlots = 32;
        availPlots = 8;
      } else if (p.title.includes('Meenatchi Farm')) {
        layoutOffers = ['Document Free'];
        pMin = 10.0;
        pMax = 100.0;
        totalPlots = 20;
        availPlots = 15;
      } else if (p.title.includes('Singapore City')) {
        layoutOffers = ['10 Sq Ft 10 Gold & Silver Coin Free', 'Document Free', 'Bank Loan', 'Plot With Rent', '75% Offer'];
        totalPlots = 60;
        availPlots = 22;
      }

      await connection.query(`
        INSERT INTO \`properties\` (
          \`id\`, \`title\`, \`location\`, \`city\`, \`price_starting\`, \`price_per_cent\`, \`price_unit\`,
          \`price_per_sqft\`, \`plot_sizes\`, \`approval\`, \`rera_number\`, \`category\`, \`image_path\`,
          \`amenities\`, \`offers\`, \`plot_min\`, \`plot_max\`, \`total_plots\`, \`available_plots\`,
          \`corner_plots\`, \`pdf_url\`, \`note\`, \`ongoing\`, \`active\`, \`is_featured\`
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?)
        ON DUPLICATE KEY UPDATE
          \`title\` = VALUES(\`title\`),
          \`location\` = VALUES(\`location\`),
          \`city\` = VALUES(\`city\`),
          \`price_starting\` = VALUES(\`price_starting\`),
          \`price_per_cent\` = COALESCE(properties.price_per_cent, VALUES(\`price_per_cent\`)),
          \`price_unit\` = COALESCE(properties.price_unit, VALUES(\`price_unit\`)),
          \`price_per_sqft\` = VALUES(\`price_per_sqft\`),
          \`plot_sizes\` = VALUES(\`plot_sizes\`),
          \`approval\` = VALUES(\`approval\`),
          \`category\` = VALUES(\`category\`),
          \`is_featured\` = VALUES(\`is_featured\`),
          \`offers\` = COALESCE(properties.offers, VALUES(\`offers\`)),
          \`plot_min\` = COALESCE(properties.plot_min, VALUES(\`plot_min\`)),
          \`plot_max\` = COALESCE(properties.plot_max, VALUES(\`plot_max\`)),
          \`total_plots\` = COALESCE(properties.total_plots, VALUES(\`total_plots\`)),
          \`available_plots\` = COALESCE(properties.available_plots, VALUES(\`available_plots\`)),
          \`corner_plots\` = COALESCE(properties.corner_plots, VALUES(\`corner_plots\`)),
          \`pdf_url\` = COALESCE(properties.pdf_url, VALUES(\`pdf_url\`)),
          \`note\` = COALESCE(properties.note, VALUES(\`note\`)),
          \`ongoing\` = COALESCE(properties.ongoing, VALUES(\`ongoing\`)),
          \`active\` = COALESCE(properties.active, VALUES(\`active\`))
      `, [
        p.id,
        p.title,
        p.location,
        p.city,
        p.priceStarting,
        numPrice,
        unit,
        p.pricePerSqFt,
        p.plotSizes,
        p.approval,
        p.reraNumber || '',
        p.category,
        defaultLandImage,
        amenities,
        JSON.stringify(layoutOffers),
        pMin,
        pMax,
        totalPlots,
        availPlots,
        cornerPlot,
        pdfUrl,
        note,
        p.isFeatured
      ]);
    }
    console.log('🏛️ Synced 31 official Lena Promoters ongoing layout projects to DB');

    // Seed Active Lucky Draw Scheme
    const [schemeCount] = await connection.query('SELECT COUNT(*) as count FROM `lucky_draw_schemes`');
    if (schemeCount[0].count === 0) {
      await connection.query(`
        INSERT INTO \`lucky_draw_schemes\` (\`scheme_name\`, \`entry_fee\`, \`bumper_prize\`, \`assured_gift\`, \`terms_summary\`, \`is_active\`)
        VALUES 
        (
          'Lena Promoters ₹500 Mega Land Lucky Draw', 
          500.00, 
          'DTCP Approved Land', 
          'Guaranteed ₹500 Worth Gift', 
          '1. Entry fee is strictly ₹500. 2. Staff verification and official payment receipt are mandatory. 3. Winner will receive free registration of land, otherwise non-winners receive guaranteed ₹500 worth gift.', 
          1
        )
      `);
      console.log('🌱 Seeded active lucky draw scheme');
    }

    // 9b. Lucky Draw Events / Seasons Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`lucky_draw_events\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`event_code\` VARCHAR(50) NOT NULL UNIQUE,
        \`event_title\` VARCHAR(150) NOT NULL,
        \`start_date\` DATE NOT NULL,
        \`end_date\` DATE NULL,
        \`bumper_prize\` VARCHAR(255) NOT NULL DEFAULT 'If you win you get a land, otherwise ₹500 worth gift',
        \`assured_gift\` VARCHAR(255) NOT NULL DEFAULT 'Guaranteed ₹500 Worth Gift Kit / Voucher',
        \`entry_fee\` DECIMAL(10,2) NOT NULL DEFAULT 500.00,
        \`status\` ENUM('ACTIVE', 'CONCLUDED', 'ARCHIVED') NOT NULL DEFAULT 'ACTIVE',
        \`winner_coupon\` VARCHAR(50) NULL,
        \`receipts_purged\` TINYINT(1) NOT NULL DEFAULT 0,
        \`purged_at\` DATETIME NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Ensure Season 1 exists if empty
    try {
      const [allEvents] = await connection.query('SELECT COUNT(*) as cnt FROM `lucky_draw_events`');
      if (allEvents[0].cnt === 0) {
        await connection.query(`
          INSERT INTO \`lucky_draw_events\` (\`id\`, \`event_code\`, \`event_title\`, \`start_date\`, \`bumper_prize\`, \`status\`)
          VALUES (1, 'SEASON-01', 'Mega Land Lucky Draw - Season 1', '2026-01-01', 'If you win you get a land, otherwise ₹500 worth gift', 'ACTIVE')
          ON DUPLICATE KEY UPDATE \`status\` = 'ACTIVE';
        `);
        console.log('🎉 Seeded default Season 1 for Lucky Draw Events');
      }
    } catch (_) {}

    // Ensure lucky_draw_coupons has event_id & rejection tracking columns
    try {
      const [colEv] = await connection.query("SHOW COLUMNS FROM `lucky_draw_coupons` LIKE 'event_id'");
      if (colEv.length === 0) {
        await connection.query("ALTER TABLE `lucky_draw_coupons` ADD COLUMN `event_id` INT NOT NULL DEFAULT 1 AFTER `id`");
      }
    } catch (_) {}
    try {
      const [colRej] = await connection.query("SHOW COLUMNS FROM `lucky_draw_coupons` LIKE 'rejection_reason'");
      if (colRej.length === 0) {
        await connection.query("ALTER TABLE `lucky_draw_coupons` ADD COLUMN `rejection_reason` VARCHAR(255) NULL AFTER `status`");
      }
    } catch (_) {}
    try {
      const [colStf] = await connection.query("SHOW COLUMNS FROM `lucky_draw_coupons` LIKE 'rejected_by_staff'");
      if (colStf.length === 0) {
        await connection.query("ALTER TABLE `lucky_draw_coupons` ADD COLUMN `rejected_by_staff` VARCHAR(150) NULL AFTER `rejection_reason`");
      }
    } catch (_) {}
    try {
      const [colAt] = await connection.query("SHOW COLUMNS FROM `lucky_draw_coupons` LIKE 'rejected_at'");
      if (colAt.length === 0) {
        await connection.query("ALTER TABLE `lucky_draw_coupons` ADD COLUMN `rejected_at` DATETIME NULL AFTER `rejected_by_staff`");
      }
    } catch (_) {}
    try {
      const [colWin] = await connection.query("SHOW COLUMNS FROM `lucky_draw_events` LIKE 'winner_coupon'");
      if (colWin.length === 0) {
        await connection.query("ALTER TABLE `lucky_draw_events` ADD COLUMN `winner_coupon` VARCHAR(50) NULL AFTER `status`");
      }
    } catch (_) {}
    try {
      const colsToAdd = [
        { name: 'event_date_time', type: 'VARCHAR(100) NULL' },
        { name: 'event_venue', type: 'VARCHAR(255) NULL' },
        { name: 'winner_draw_time', type: 'VARCHAR(50) NULL' },
        { name: 'winner_plot_details', type: 'VARCHAR(255) NULL' },
        { name: 'winner_name', type: 'VARCHAR(150) NULL' },
        { name: 'winner_phone', type: 'VARCHAR(50) NULL' },
        { name: 'winner_address', type: 'TEXT NULL' },
        { name: 'winner_aadhar_pan', type: 'VARCHAR(100) NULL' },
      ];
      for (const col of colsToAdd) {
        const [cExists] = await connection.query(`SHOW COLUMNS FROM \`lucky_draw_events\` LIKE "${col.name}"`);
        if (cExists.length === 0) {
          await connection.query(`ALTER TABLE \`lucky_draw_events\` ADD COLUMN \`${col.name}\` ${col.type}`);
        }
      }
    } catch (_) {}

    // Auto-clean any legacy coupons: ensure rejected coupons use clean REJ-<number> format without timestamps
    try {
      const [rejRows] = await connection.query(
        "SELECT id, coupon_number, status FROM `lucky_draw_coupons` WHERE coupon_number LIKE 'REJ-%' OR status = 'REJECTED'"
      );
      for (const r of rejRows) {
        let cleanRej = r.coupon_number;
        if (cleanRej.startsWith('REJ-')) {
          // Strip long trailing epoch timestamp: e.g. REJ-8917-1731405928123 -> REJ-8917
          cleanRej = cleanRej.replace(/-[0-9]{10,}$/, '');
        } else if (r.status === 'REJECTED') {
          cleanRej = `REJ-${r.coupon_number}`;
        }

        if (cleanRej !== r.coupon_number) {
          const [conflict] = await connection.query(
            "SELECT id FROM `lucky_draw_coupons` WHERE coupon_number = ? AND id != ?",
            [cleanRej, r.id]
          );
          if (conflict.length === 0) {
            await connection.query(
              "UPDATE `lucky_draw_coupons` SET coupon_number = ?, status = 'REJECTED' WHERE id = ?",
              [cleanRej, r.id]
            );
            console.log(`🔧 [Auto-Clean] Formatted rejected coupon to ${cleanRej}`);
          }
        }
      }
    } catch (_) {}

    // ==========================================================
    // CRM DATABASE MODULE INITIALIZATION
    // ==========================================================

    // 10. Teams Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`teams\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`name\` VARCHAR(150) NOT NULL UNIQUE,
        \`lead_id\` INT NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_team_lead\` (\`lead_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 11. Staff Users Table Enhancements for CRM
    try {
      const [tIdCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'team_id'");
      if (tIdCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `team_id` INT NULL AFTER `role`");
      }
      const [mcpCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'must_change_password'");
      if (mcpCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `must_change_password` TINYINT(1) NOT NULL DEFAULT 0 AFTER `team_id`");
      }
      const [plainPassCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'plain_password'");
      if (plainPassCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `plain_password` VARCHAR(255) NULL AFTER `password_hash`");
      }
      const [createdByCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'created_by'");
      if (createdByCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `created_by` INT NULL AFTER `must_change_password`");
      }
      const [deptCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'department'");
      if (deptCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `department` VARCHAR(100) NULL AFTER `role`");
      }

      const [permCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'permissions'");
      if (permCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `permissions` JSON NULL AFTER `department`");
      }

      const [desigCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'designation'");
      if (desigCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `designation` VARCHAR(150) NULL AFTER `role`");
      }
      const [managedTeamsCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'managed_teams'");
      if (managedTeamsCol.length === 0) {
        await connection.query("ALTER TABLE `staff_users` ADD COLUMN `managed_teams` JSON NULL AFTER `team_id`");
      }


      // 11b. Staff Mandatory & Optional Profile Setup Columns
      const staffProfileCols = [
        { name: 'dob', type: 'DATE NULL' },
        { name: 'date_of_joining', type: 'DATE NULL' },
        { name: 'salary_fixed', type: 'DECIMAL(12, 2) NULL' },
        { name: 'personal_phone', type: 'VARCHAR(25) NULL' },
        { name: 'aadhar_no', type: 'VARCHAR(25) NULL' },
        { name: 'pan_no', type: 'VARCHAR(25) NULL' },
        { name: 'bank_name', type: 'VARCHAR(150) NULL' },
        { name: 'account_no', type: 'VARCHAR(50) NULL' },
        { name: 'bank_branch', type: 'VARCHAR(150) NULL' },
        { name: 'ifsc_code', type: 'VARCHAR(25) NULL' },
        { name: 'profile_pic', type: 'TEXT NULL' },
        { name: 'address', type: 'TEXT NULL' },
        { name: 'blood_group', type: 'VARCHAR(20) NULL' },
        { name: 'marital_status', type: 'VARCHAR(50) NULL' },
        { name: 'marriage_date', type: 'DATE NULL' },
        { name: 'parents', type: 'JSON NULL' },
        { name: 'siblings', type: 'JSON NULL' },
        { name: 'children', type: 'JSON NULL' },
        { name: 'spouse', type: 'JSON NULL' },
        { name: 'work_experience', type: 'JSON NULL' },
        { name: 'is_profile_completed', type: 'TINYINT(1) NOT NULL DEFAULT 0' },
        { name: 'is_verified_employee', type: 'TINYINT(1) NOT NULL DEFAULT 0' },
      ];

      for (const col of staffProfileCols) {
        const [c] = await connection.query(`SHOW COLUMNS FROM \`staff_users\` LIKE '${col.name}'`);
        if (c.length === 0) {
          await connection.query(`ALTER TABLE \`staff_users\` ADD COLUMN \`${col.name}\` ${col.type}`);
        }
      }
    } catch (e) {
      console.warn('Notice updating staff_users columns:', e.message);
    }

    // 12. Customer Leads Table (Sales Leads)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`customer_leads\` (
        \`id\` VARCHAR(60) PRIMARY KEY,
        \`name\` VARCHAR(150) NOT NULL,
        \`phone\` VARCHAR(25) NOT NULL UNIQUE,
        \`source\` VARCHAR(100) NULL,
        \`project\` VARCHAR(150) NULL,
        \`note\` TEXT NULL,
        \`lead_id\` INT NULL,
        \`employee_id\` INT NULL,
        \`assigned_at\` DATETIME NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_lead_team\` (\`lead_id\`),
        INDEX \`idx_lead_employee\` (\`employee_id\`),
        INDEX \`idx_lead_phone\` (\`phone\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // 13. Tasks Table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`tasks\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`title\` VARCHAR(255) NOT NULL,
        \`description\` TEXT NULL,
        \`employee_id\` INT NULL,
        \`lead_id\` INT NULL,
        \`priority\` ENUM('Low', 'Medium', 'High') NOT NULL DEFAULT 'Medium',
        \`status\` ENUM('Pending', 'Ongoing', 'Completed') NOT NULL DEFAULT 'Pending',
        \`due_date\` DATE NOT NULL,
        \`completed_at\` DATETIME NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_task_employee\` (\`employee_id\`),
        INDEX \`idx_task_lead\` (\`lead_id\`),
        INDEX \`idx_task_status\` (\`status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    try {
      await connection.query('ALTER TABLE `tasks` MODIFY COLUMN `employee_id` INT NULL');
      await connection.query('ALTER TABLE `tasks` MODIFY COLUMN `lead_id` INT NULL');
    } catch (_) {}

    // 14. Work Reports Table (Post-call Entries)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`work_reports\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`employee_id\` INT NOT NULL,
        \`customer_lead_id\` VARCHAR(60) NULL,
        \`report_date\` DATE NOT NULL,
        \`task_desc\` VARCHAR(255) NULL,
        \`customer_name\` VARCHAR(150) NOT NULL,
        \`contact_phone\` VARCHAR(25) NOT NULL,
        \`whatsapp_phone\` VARCHAR(25) NOT NULL,
        \`source\` VARCHAR(100) NOT NULL,
        \`call_type\` VARCHAR(100) NOT NULL,
        \`call_status\` VARCHAR(100) NOT NULL,
        \`call_time\` VARCHAR(10) NULL,
        \`call_duration\` INT NULL DEFAULT 0,
        \`call_notes\` TEXT NULL,
        \`project\` VARCHAR(500) NULL,
        \`offer\` VARCHAR(150) NULL,
        \`property_type\` VARCHAR(100) NULL,
        \`purpose\` VARCHAR(100) NULL,
        \`payment\` VARCHAR(100) NULL,
        \`plot\` VARCHAR(100) NULL,
        \`budget\` VARCHAR(100) NULL,
        \`stage\` VARCHAR(100) NULL,
        \`qualification\` VARCHAR(50) NULL,
        \`follow_up_date\` DATE NULL,
        \`site_visit\` VARCHAR(50) NOT NULL DEFAULT 'Not Planned',
        \`work_status\` VARCHAR(50) NOT NULL DEFAULT 'Pending',
        \`requirement\` TEXT NULL,
        \`next_action\` VARCHAR(100) NOT NULL,
        \`remarks\` TEXT NULL,
        \`calls\` INT NOT NULL DEFAULT 1,
        \`discussed_layout\` TEXT NULL,
        \`corner_plot\` VARCHAR(10) NULL,
        \`not_interested_reason\` TEXT NULL,
        \`client_location\` VARCHAR(255) NULL,
        \`interested_schemes\` VARCHAR(255) NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_rep_emp_date\` (\`employee_id\`, \`report_date\`),
        INDEX \`idx_rep_date\` (\`report_date\`, \`id\`),
        INDEX \`idx_rep_cust_lead\` (\`customer_lead_id\`),
        INDEX \`idx_rep_call_status\` (\`call_status\`),
        INDEX \`idx_rep_contact\` (\`contact_phone\`),
        INDEX \`idx_rep_followup\` (\`follow_up_date\`, \`work_status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Ensure idx_rep_date exists on existing work_reports tables for fast date-ordered MD queries
    try {
      const [idxCheck] = await connection.query("SHOW INDEX FROM `work_reports` WHERE Key_name = 'idx_rep_date'");
      if (idxCheck.length === 0) {
        await connection.query('ALTER TABLE `work_reports` ADD INDEX `idx_rep_date` (`report_date`, `id`)');
      }
    } catch (_) {}

    // Ensure new columns exist on work_reports if table was created previously
    const reportExtraCols = [
      { name: 'discussed_layout', type: 'TEXT NULL' },
      { name: 'corner_plot', type: 'VARCHAR(10) NULL' },
      { name: 'not_interested_reason', type: 'TEXT NULL' },
      { name: 'client_location', type: 'VARCHAR(255) NULL' },
      { name: 'interested_schemes', type: 'VARCHAR(255) NULL' },
    ];
    for (const col of reportExtraCols) {
      try {
        const [exists] = await connection.query(`SHOW COLUMNS FROM \`work_reports\` LIKE '${col.name}'`);
        if (exists.length === 0) {
          await connection.query(`ALTER TABLE \`work_reports\` ADD COLUMN \`${col.name}\` ${col.type}`);
        }
      } catch (_) {}
    }

    // 15. Config Options Table (Dropdown lists & reference data)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`config_options\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`list_name\` VARCHAR(100) NOT NULL UNIQUE,
        \`list_values\` JSON NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    // Seed Config Options from DEFAULT_CRM_OPTIONS
    const { DEFAULT_CRM_OPTIONS } = require('./crmOptions');
    for (const [key, values] of Object.entries(DEFAULT_CRM_OPTIONS)) {
      await connection.query(
        `INSERT INTO \`config_options\` (\`list_name\`, \`list_values\`)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE \`list_name\` = VALUES(\`list_name\`)`,
        [key, JSON.stringify(values)]
      );
    }
    console.log('📋 Synced CRM reference data dropdown options to DB');

    // 16. Staff Phone Call Logs Table (Synced from Lena Staff mobile app -> used in CRM Call Entry)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`staff_call_logs\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`staff_id\` INT NOT NULL,
        \`employee_id\` VARCHAR(50) NULL,
        \`staff_name\` VARCHAR(150) NULL,
        \`branch_location\` VARCHAR(150) NULL,
        \`phone_number\` VARCHAR(30) NOT NULL,
        \`phone_normalized\` VARCHAR(15) NULL,
        \`contact_name\` VARCHAR(150) NULL,
        \`call_type\` VARCHAR(20) NOT NULL DEFAULT 'UNKNOWN',
        \`duration_seconds\` INT NOT NULL DEFAULT 0,
        \`call_timestamp\` DATETIME NOT NULL,
        \`device_call_key\` VARCHAR(160) NOT NULL,
        \`is_added_to_entry\` TINYINT(1) NOT NULL DEFAULT 0,
        \`crm_report_id\` VARCHAR(64) NULL,
        \`reconnect_cycle_id\` BIGINT NULL,
        \`synced_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY \`uq_staff_device_call\` (\`staff_id\`, \`device_call_key\`),
        INDEX \`idx_call_staff_time\` (\`staff_id\`, \`call_timestamp\`),
        INDEX \`idx_call_phone_time\` (\`phone_number\`, \`call_timestamp\`),
        INDEX \`idx_call_type_time\` (\`call_type\`, \`call_timestamp\`),
        INDEX \`ix_call_logs_staff_phone_ts\` (\`staff_id\`, \`phone_normalized\`, \`call_timestamp\`),
        INDEX \`ix_call_logs_reconnect_cycle\` (\`reconnect_cycle_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('📞 Verified staff_call_logs table in DB');

    // 16a. Reconnect Cycles Table (Missed-call reconnect tracking)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`reconnect_cycles\` (
        \`id\` BIGINT PRIMARY KEY AUTO_INCREMENT,
        \`staff_id\` BIGINT NOT NULL,
        \`phone_normalized\` VARCHAR(15) NOT NULL,
        \`status\` VARCHAR(10) NOT NULL,
        \`first_missed_at\` DATETIME NOT NULL,
        \`last_missed_at\` DATETIME NOT NULL,
        \`missed_count\` INT NOT NULL DEFAULT 0,
        \`attempt_count\` INT NOT NULL DEFAULT 0,
        \`closed_at\` DATETIME NULL,
        \`closed_by_call_log_id\` BIGINT NULL,
        \`open_key\` VARCHAR(40) NULL,
        UNIQUE KEY \`ux_one_open_cycle\` (\`open_key\`),
        INDEX \`ix_cycles_staff_status\` (\`staff_id\`, \`status\`, \`closed_at\`),
        INDEX \`ix_cycles_staff_phone\` (\`staff_id\`, \`phone_normalized\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🔁 Verified reconnect_cycles table in DB');

    // 16b. CRM Follow-ups Table (v2.2)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`crm_followups\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`report_id\` VARCHAR(64) NULL,
        \`customer_phone\` VARCHAR(30) NOT NULL,
        \`customer_name\` VARCHAR(150) NULL,
        \`due_date\` DATE NOT NULL,
        \`due_time\` TIME NULL,
        \`followup_type\` ENUM('PHONE_CALL', 'WHATSAPP', 'OFFICE_MEETING', 'SITE_VISIT') NOT NULL,
        \`agenda_notes\` TEXT NULL,
        \`opportunity_name\` VARCHAR(255) NULL,
        \`status\` ENUM('PENDING', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
        \`completed_at\` DATETIME NULL,
        \`completed_by_staff_id\` INT NULL,
        \`outcome\` VARCHAR(255) NULL,
        \`call_status\` VARCHAR(100) NULL,
        \`notes\` TEXT NULL,
        \`original_due_date\` DATE NULL,
        \`original_due_time\` TIME NULL,
        \`reschedule_count\` INT NOT NULL DEFAULT 0,
        \`cancelled_reason\` TEXT NULL,
        \`staff_id\` INT NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_followup_staff_status\` (\`staff_id\`, \`status\`),
        INDEX \`idx_followup_due_date\` (\`due_date\`, \`status\`),
        INDEX \`idx_followup_customer_phone\` (\`customer_phone\`),
        UNIQUE KEY \`uq_followup_staff_customer_datetime\` (\`staff_id\`, \`customer_phone\`, \`due_date\`, \`due_time\`, \`status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('📅 Verified crm_followups table in DB');

    // 17. Daily Promotional Posts Table (One post per day, for customer app weekly carousel)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`daily_posts\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`post_date\` DATE NOT NULL UNIQUE,
        \`image_url\` VARCHAR(500) NOT NULL,
        \`caption\` VARCHAR(255) NULL,
        \`created_by\` INT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_post_date\` (\`post_date\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🖼️ Verified daily_posts table in DB');

    // 18. Automated Greeting Logs Table (Tracks automated Birthday & Anniversary wishes)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`automated_greeting_logs\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`recipient_type\` ENUM('CUSTOMER', 'STAFF') NOT NULL,
        \`recipient_id\` INT NOT NULL,
        \`recipient_name\` VARCHAR(150) NOT NULL,
        \`recipient_email\` VARCHAR(150) NOT NULL,
        \`greeting_type\` ENUM('BIRTHDAY', 'ANNIVERSARY') NOT NULL,
        \`event_date\` VARCHAR(20) NOT NULL,
        \`sent_year\` INT NOT NULL,
        \`status\` VARCHAR(30) NOT NULL DEFAULT 'SENT',
        \`message_id\` VARCHAR(150) NULL,
        \`error_message\` TEXT NULL,
        \`sent_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY \`uq_recipient_event_year\` (\`recipient_type\`, \`recipient_id\`, \`greeting_type\`, \`sent_year\`),
        INDEX \`idx_greeting_lookup\` (\`recipient_type\`, \`event_date\`),
        INDEX \`idx_sent_year\` (\`sent_year\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🎉 Verified automated_greeting_logs table in DB');

    // 19. Leave Applications Table (3-tier approval: Staff -> TL -> GM -> HR)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`leave_applications\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`employee_id\` INT NOT NULL,
        \`employee_code\` VARCHAR(50) NOT NULL,
        \`employee_name\` VARCHAR(150) NOT NULL,
        \`designation\` VARCHAR(150) NULL,
        \`department\` VARCHAR(100) NULL,
        \`leave_team_type\` VARCHAR(20) NULL,
        \`application_date\` DATE NOT NULL,
        \`leave_for\` VARCHAR(50) NOT NULL,
        \`period_from\` DATE NOT NULL,
        \`period_to\` DATE NOT NULL,
        \`session_type\` VARCHAR(30) NOT NULL DEFAULT 'FULL_DAY',
        \`permission_hours\` DECIMAL(3,1) NULL DEFAULT NULL,
        \`permission_time\` VARCHAR(50) NULL DEFAULT NULL,
        \`number_of_days\` DECIMAL(4,1) NOT NULL DEFAULT 1.0,
        \`already_took_leave_count\` DECIMAL(4,1) NOT NULL DEFAULT 0.0,
        \`already_took_permission_count\` INT NOT NULL DEFAULT 0,
        \`reason\` TEXT NOT NULL,
        \`handover_person_id\` INT NULL,
        \`handover_person_name\` VARCHAR(150) NULL,
        \`handover_work_details\` TEXT NULL,
        \`acting_representative_id\` INT NULL,
        \`acting_representative_name\` VARCHAR(150) NULL,
        \`employee_signature\` VARCHAR(255) NULL,
        \`tl_id\` INT NULL,
        \`tl_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        \`tl_approved_by\` INT NULL,
        \`tl_approved_name\` VARCHAR(150) NULL,
        \`tl_comments\` TEXT NULL,
        \`tl_action_at\` DATETIME NULL,
        \`sales_head_id\` INT NULL,
        \`sales_head_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        \`sales_head_approved_by\` INT NULL,
        \`sales_head_approved_name\` VARCHAR(150) NULL,
        \`sales_head_comments\` TEXT NULL,
        \`sales_head_action_at\` DATETIME NULL,
        \`gm_id\` INT NULL,
        \`gm_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        \`gm_approved_by\` INT NULL,
        \`gm_approved_name\` VARCHAR(150) NULL,
        \`gm_comments\` TEXT NULL,
        \`gm_action_at\` DATETIME NULL,
        \`hr_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING',
        \`hr_approved_by\` INT NULL,
        \`hr_approved_name\` VARCHAR(150) NULL,
        \`hr_comments\` TEXT NULL,
        \`hr_action_at\` DATETIME NULL,
        \`status\` VARCHAR(30) NOT NULL DEFAULT 'PENDING_TL',
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_leave_employee\` (\`employee_id\`),
        INDEX \`idx_leave_status\` (\`status\`),
        INDEX \`idx_leave_dates\` (\`application_date\`, \`period_from\`, \`period_to\`),
        INDEX \`idx_leave_tl\` (\`tl_id\`, \`tl_status\`),
        INDEX \`idx_leave_sales_head\` (\`sales_head_id\`, \`sales_head_status\`),
        INDEX \`idx_leave_gm\` (\`gm_id\`, \`gm_status\`),
        INDEX \`idx_leave_hr\` (\`hr_status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('📋 Verified leave_applications table in DB');

    // Ensure acting_representative columns exist on leave_applications
    try {
      const [repCol] = await connection.query("SHOW COLUMNS FROM `leave_applications` LIKE 'acting_representative_id'");
      if (repCol.length === 0) {
        await connection.query('ALTER TABLE `leave_applications` ADD COLUMN `acting_representative_id` INT NULL, ADD COLUMN `acting_representative_name` VARCHAR(150) NULL');
      }
    } catch (_) {}

    // Ensure sales_head columns exist on leave_applications (4-tier / 5-tier flow)
    try {
      const [shCol] = await connection.query("SHOW COLUMNS FROM `leave_applications` LIKE 'sales_head_status'");
      if (shCol.length === 0) {
        await connection.query(`
          ALTER TABLE \`leave_applications\` 
          ADD COLUMN \`sales_head_id\` INT NULL AFTER \`tl_action_at\`,
          ADD COLUMN \`sales_head_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING' AFTER \`sales_head_id\`,
          ADD COLUMN \`sales_head_approved_by\` INT NULL AFTER \`sales_head_status\`,
          ADD COLUMN \`sales_head_approved_name\` VARCHAR(150) NULL AFTER \`sales_head_approved_by\`,
          ADD COLUMN \`sales_head_comments\` TEXT NULL AFTER \`sales_head_approved_name\`,
          ADD COLUMN \`sales_head_action_at\` DATETIME NULL AFTER \`sales_head_comments\`
        `);
      }
    } catch (_) {}

    // Ensure doc_head columns exist on leave_applications (5-tier Head Office flow: TL -> Sales Head -> Doc Head -> GM -> HR)
    try {
      const [dhCol] = await connection.query("SHOW COLUMNS FROM `leave_applications` LIKE 'doc_head_status'");
      if (dhCol.length === 0) {
        await connection.query(`
          ALTER TABLE \`leave_applications\` 
          ADD COLUMN \`doc_head_id\` INT NULL AFTER \`sales_head_action_at\`,
          ADD COLUMN \`doc_head_status\` VARCHAR(20) NOT NULL DEFAULT 'PENDING' AFTER \`doc_head_id\`,
          ADD COLUMN \`doc_head_approved_by\` INT NULL AFTER \`doc_head_status\`,
          ADD COLUMN \`doc_head_approved_name\` VARCHAR(150) NULL AFTER \`doc_head_approved_by\`,
          ADD COLUMN \`doc_head_comments\` TEXT NULL AFTER \`doc_head_approved_name\`,
          ADD COLUMN \`doc_head_action_at\` DATETIME NULL AFTER \`doc_head_comments\`
        `);
      }
    } catch (_) {}

    // Auto-heal any legacy leaves where GM approved directly but was falsely stored under tl_status
    try {
      await connection.query(`
        UPDATE leave_applications la
        JOIN staff_users s ON la.tl_approved_by = s.id
        SET la.tl_status = 'SKIPPED',
            la.gm_status = IF(la.gm_status = 'PENDING', 'APPROVED', la.gm_status),
            la.gm_approved_by = IF(la.gm_approved_by IS NULL, la.tl_approved_by, la.gm_approved_by),
            la.gm_approved_name = IF(la.gm_approved_name IS NULL, la.tl_approved_name, la.gm_approved_name),
            la.gm_action_at = IF(la.gm_action_at IS NULL, la.tl_action_at, la.gm_action_at),
            la.tl_approved_by = NULL,
            la.tl_approved_name = NULL,
            la.status = IF(la.status = 'PENDING_GM', 'PENDING_HR', la.status)
        WHERE (s.role IN ('GENERAL_MANAGER', 'SALES_HEAD') OR s.designation LIKE '%General Manager%' OR s.designation LIKE '%GM%')
          AND (la.tl_id IS NULL OR la.tl_id != s.id)
          AND la.tl_status = 'APPROVED'
      `);
    } catch (_) {}

    // 20. Gate Passes Table (Official/Field Work/Emergency/Personal exit from office)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`gate_passes\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`pass_number\` VARCHAR(50) NOT NULL UNIQUE,
        \`employee_id\` INT NOT NULL,
        \`employee_code\` VARCHAR(50) NOT NULL,
        \`employee_name\` VARCHAR(150) NOT NULL,
        \`department\` VARCHAR(100) NOT NULL,
        \`date\` DATE NOT NULL,
        \`purpose\` VARCHAR(50) NOT NULL,
        \`purpose_other\` VARCHAR(150) NULL,
        \`reason\` TEXT NOT NULL,
        \`out_time\` VARCHAR(30) NOT NULL,
        \`expected_return\` VARCHAR(30) NOT NULL,
        \`actual_return_time\` VARCHAR(30) NULL,
        \`employee_signature\` VARCHAR(255) NULL,
        \`approval_status\` VARCHAR(30) NOT NULL DEFAULT 'PENDING',
        \`approved_by_id\` INT NULL,
        \`approved_by_name\` VARCHAR(150) NULL,
        \`approved_at\` DATETIME NULL,
        \`security_out_by\` INT NULL,
        \`security_out_at\` DATETIME NULL,
        \`return_recorded_at\` DATETIME NULL,
        \`return_recorded_by\` INT NULL,
        \`return_recorded_name\` VARCHAR(150) NULL,
        \`remarks\` TEXT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_gatepass_emp\` (\`employee_id\`),
        INDEX \`idx_gatepass_status\` (\`approval_status\`),
        INDEX \`idx_gatepass_date\` (\`date\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🚪 Verified gate_passes table in DB');

    // 21. Visitors Table (Front Office Desk & Management Follow-up Tickets)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`visitors\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`visitor_id\` VARCHAR(64) NOT NULL UNIQUE,
        \`ticket_id\` VARCHAR(64) NOT NULL UNIQUE,
        \`name\` VARCHAR(150) NOT NULL,
        \`mobile_number\` VARCHAR(20) NOT NULL,
        \`visitor_location\` VARCHAR(150) NULL,
        \`purpose_of_visit\` VARCHAR(60) NOT NULL,
        \`person_to_meet\` VARCHAR(150) NOT NULL,
        \`person_to_meet_id\` INT NULL,
        \`branch_id\` INT NULL,
        \`branch_name\` VARCHAR(100) NOT NULL,
        \`referred_by\` VARCHAR(150) NULL,
        \`refreshment_status\` ENUM('Accepted', 'Refused', 'Not Offered') NOT NULL DEFAULT 'Not Offered',
        \`initial_remarks\` TEXT NULL,
        \`registered_by_id\` INT NOT NULL,
        \`registered_by_name\` VARCHAR(150) NOT NULL,
        \`visit_date\` DATE NOT NULL,
        \`visit_time\` VARCHAR(20) NOT NULL,
        \`in_time\` VARCHAR(20) NULL COMMENT 'Auto-calculated entry time when visitor enters',
        \`out_time\` VARCHAR(20) NULL COMMENT 'Exit time (set after refreshment update)',
        \`ticket_status\` ENUM('Open', 'In Progress', 'Follow-up Required', 'Completed', 'Closed') NOT NULL DEFAULT 'Open',
        \`conclusion\` VARCHAR(60) NULL,
        \`conclusion_remarks\` TEXT NULL,
        \`follow_up_date\` DATE NULL,
        \`site_visit_date\` DATE NULL,
        \`interview_date\` DATE NULL,
        \`closed_at\` DATETIME NULL,
        \`closed_by_id\` INT NULL,
        \`closed_by_name\` VARCHAR(150) NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_visitor_mobile\` (\`mobile_number\`),
        INDEX \`idx_visitor_branch\` (\`branch_name\`),
        INDEX \`idx_visitor_date\` (\`visit_date\`),
        INDEX \`idx_visitor_status\` (\`ticket_status\`),
        INDEX \`idx_visitor_purpose\` (\`purpose_of_visit\`),
        INDEX \`idx_visitor_conclusion\` (\`conclusion\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('👥 Verified visitors table in DB');

    // 22. Visitor Ticket History Table (Activity Audit Log)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`visitor_ticket_history\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`visitor_id\` INT NOT NULL,
        \`ticket_id\` VARCHAR(64) NOT NULL,
        \`action\` VARCHAR(50) NOT NULL,
        \`old_status\` VARCHAR(50) NULL,
        \`new_status\` VARCHAR(50) NOT NULL,
        \`conclusion\` VARCHAR(60) NULL,
        \`remarks\` TEXT NOT NULL,
        \`follow_up_date\` DATE NULL,
        \`site_visit_date\` DATE NULL,
        \`interview_date\` DATE NULL,
        \`updated_by_id\` INT NOT NULL,
        \`updated_by_name\` VARCHAR(150) NOT NULL,
        \`updated_by_role\` VARCHAR(50) NOT NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX \`idx_vth_visitor\` (\`visitor_id\`),
        INDEX \`idx_vth_ticket\` (\`ticket_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🎫 Verified visitor_ticket_history table in DB');

    // Ensure call_log_tracking_since column exists on staff_users (upcoming-only call log anchor timestamp)
    try {
      const [trackingCol] = await connection.query("SHOW COLUMNS FROM `staff_users` LIKE 'call_log_tracking_since'");
      if (trackingCol.length === 0) {
        await connection.query('ALTER TABLE `staff_users` ADD COLUMN `call_log_tracking_since` DATETIME NULL');
      }
    } catch (_) {}

    // Note: Mock coupon seeding disabled to retain only real applicant and verified coupon entries.

    // Add in_time and out_time columns if they don't exist
    try {
      const [cols] = await connection.query('SHOW COLUMNS FROM `visitors`');
      const colNames = cols.map((c) => c.Field);
      if (!colNames.includes('in_time')) {
        await connection.query('ALTER TABLE `visitors` ADD COLUMN `in_time` VARCHAR(20) NULL COMMENT "Auto-calculated entry time when visitor enters"');
      }
      if (!colNames.includes('out_time')) {
        await connection.query('ALTER TABLE `visitors` ADD COLUMN `out_time` VARCHAR(20) NULL COMMENT "Exit time (set after refreshment update)"');
      }
      if (!colNames.includes('visitor_location')) {
        await connection.query('ALTER TABLE `visitors` ADD COLUMN `visitor_location` VARCHAR(150) NULL COMMENT "Visitor native place / location"');
      }
    } catch (err) {
      console.log('ℹ️ Could not verify/add in_time and out_time columns to visitors table');
    }

    // 23. HR Candidate Entries Table (Completely separate from staff work_reports / call entries)
    await connection.query(`
      CREATE TABLE IF NOT EXISTS \`hr_candidates\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`candidate_code\` VARCHAR(40) NULL,
        \`name\` VARCHAR(150) NOT NULL,
        \`mobile_number\` VARCHAR(20) NOT NULL,
        \`alt_number\` VARCHAR(20) NULL,
        \`email\` VARCHAR(150) NULL,
        \`location\` VARCHAR(150) NULL,
        \`gender\` VARCHAR(30) NULL,
        \`walkin_branch\` VARCHAR(120) NULL,
        \`qualification\` VARCHAR(150) NULL,
        \`work_experience\` VARCHAR(150) NULL,
        \`department\` VARCHAR(120) NULL,
        \`resume_url\` TEXT NULL,
        \`resume_name\` VARCHAR(255) NULL,
        \`candidate_status\` VARCHAR(80) NOT NULL DEFAULT 'Scheduled for Walk-in',
        \`walkin_date\` DATE NULL,
        \`walkin_time\` VARCHAR(30) NULL,
        \`follow_up_date\` DATE NULL,
        \`follow_up_time\` VARCHAR(30) NULL,
        \`remarks\` TEXT NULL,
        \`source\` VARCHAR(80) NOT NULL DEFAULT 'Phone Call Log',
        \`call_log_id\` INT NULL,
        \`entered_by_id\` INT NOT NULL,
        \`entered_by_name\` VARCHAR(150) NULL,
        \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX \`idx_hrc_mobile\` (\`mobile_number\`),
        INDEX \`idx_hrc_status\` (\`candidate_status\`),
        INDEX \`idx_hrc_branch\` (\`walkin_branch\`),
        INDEX \`idx_hrc_dept\` (\`department\`),
        INDEX \`idx_hrc_created\` (\`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    console.log('🧑‍💼 Verified hr_candidates table in DB');

  } catch (err) {
    const errorDetail = err.code || err.message || 'ECONNREFUSED';
    console.error(`⚠️ Database Initialization Notice: ${errorDetail}`);
    if (errorDetail.includes('ECONNREFUSED')) {
      console.log('👉 MySQL is not running on ' + (process.env.DB_HOST || 'localhost') + ':' + (process.env.DB_PORT || '3306') + '.');
      console.log('💡 To connect database: Set your MySQL host/user/pass in .env (e.g. Hostinger or local XAMPP).');
    } else {
      console.log('👉 Please check your database credentials in .env');
    }
  } finally {
    if (connection) connection.release();
  }
}

module.exports = {
  pool,
  initializeDatabase,
};
