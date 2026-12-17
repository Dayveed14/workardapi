// ============================================================
// Changes to tables that ALREADY exist on a live database.
// schema.sql only creates missing tables (CREATE TABLE IF NOT EXISTS), so new
// columns and new ENUM values for existing tables are added here.
// npm run db:init runs this after schema.sql. Every step checks first, so it is
// safe to run again and again (MySQL 8 has no "ADD COLUMN IF NOT EXISTS").
// ============================================================

// Add a column only if the table doesn't have it yet
async function addColumn(conn, table, column, definition) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  if (!rows.length) await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

// Adds an index if it isn't there yet
async function addIndex(conn, table, name, columns) {
  const [rows] = await conn.query(
    'SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [table, name]
  );
  if (!rows.length) await conn.query(`ALTER TABLE ${table} ADD KEY ${name} (${columns})`);
}

export async function runUpgrades(conn) {
  // Sales: customers can be marked as a lost deal
  await conn.query("ALTER TABLE customers MODIFY stage ENUM('lead','prospect','customer','lost','inactive') NOT NULL DEFAULT 'lead'");

  // Plans: new organisations start on a free trial
  await conn.query("ALTER TABLE subscriptions MODIFY status ENUM('pending_payment','trial','active') NOT NULL DEFAULT 'trial'");

  // CRM: who gave this customer to the person handling it, and when
  await addColumn(conn, 'customers', 'assigned_by', 'BIGINT UNSIGNED NULL AFTER assigned_employee_id');
  await addColumn(conn, 'customers', 'assigned_at', 'DATETIME NULL AFTER assigned_by');

  // Billing: monthly or yearly, renewed automatically by Paystack
  await addColumn(conn, 'subscriptions', 'billing_interval', "ENUM('monthly','yearly') NULL");
  await addColumn(conn, 'subscriptions', 'auto_renew', 'TINYINT(1) NOT NULL DEFAULT 1');
  await addColumn(conn, 'subscriptions', 'renewal_problem', 'VARCHAR(255) NULL');
  await addColumn(conn, 'subscriptions', 'paystack_customer_code', 'VARCHAR(64) NULL');
  await addColumn(conn, 'subscriptions', 'paystack_authorization_code', 'VARCHAR(64) NULL');
  await addColumn(conn, 'subscriptions', 'paystack_subscription_code', 'VARCHAR(64) NULL');
  await addColumn(conn, 'subscriptions', 'paystack_email_token', 'VARCHAR(64) NULL');
  await addColumn(conn, 'subscriptions', 'next_plan', "ENUM('starter','business','enterprise') NULL");
  await addColumn(conn, 'subscriptions', 'next_interval', "ENUM('monthly','yearly') NULL");
  await conn.query("UPDATE subscriptions SET billing_interval = 'yearly' WHERE status = 'active' AND is_legacy = 0 AND billing_interval IS NULL");
  await addColumn(conn, 'billing_payments', 'billing_interval', "ENUM('monthly','yearly') NULL AFTER kind");
  await conn.query("ALTER TABLE billing_payments MODIFY kind ENUM('new','renewal','upgrade','auto_renewal') NOT NULL");
  await conn.query('ALTER TABLE billing_payments MODIFY reference VARCHAR(100) NOT NULL');

  // Projects: a task can belong to a project
  await addColumn(conn, 'tasks', 'project_id', 'BIGINT UNSIGNED NULL AFTER customer_id');
  // Several people per task: everyone already assigned becomes the task's first (lead) assignee
  const [hasAssignees] = await conn.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'task_assignees'");
  if (hasAssignees.length) {
    await conn.query('INSERT IGNORE INTO task_assignees (task_id, employee_id) SELECT id, assigned_employee_id FROM tasks');
  }

  // Meetings: repeat on chosen weekdays (each with its own time), every N weeks, or monthly
  const [hasMeetings] = await conn.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings'");
  if (hasMeetings.length) {
    await conn.query("ALTER TABLE meetings MODIFY repeat_rule ENUM('none','daily','weekdays','weekly','monthly') NOT NULL DEFAULT 'none'");
    await addColumn(conn, 'meetings', 'repeat_every', 'TINYINT UNSIGNED NOT NULL DEFAULT 1 AFTER repeat_rule');
    await addColumn(conn, 'meetings', 'repeat_days', 'VARCHAR(200) NULL AFTER repeat_every');
  }

  // Super admin: lock users, suspend companies, admin log-in codes
  await addColumn(conn, 'users', 'locked_at', 'DATETIME NULL AFTER last_login_at');
  await addColumn(conn, 'organizations', 'suspended_at', 'DATETIME NULL');
  await addColumn(conn, 'organizations', 'suspended_reason', 'VARCHAR(255) NULL');
  await conn.query("ALTER TABLE otp_codes MODIFY purpose ENUM('signup','login','reset','admin') NOT NULL");

  // Offboarding: checklists share the onboarding tables (kind), notice period per company
  await addColumn(conn, 'onboarding_templates', 'kind', "ENUM('onboarding','offboarding') NOT NULL DEFAULT 'onboarding' AFTER description");
  await conn.query("ALTER TABLE onboarding_templates MODIFY suits ENUM('everyone','staff','managers','resignation','termination') NOT NULL DEFAULT 'everyone'");
  await addColumn(conn, 'onboarding_template_items', 'asks_for_note', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER due_day');
  await addColumn(conn, 'organizations', 'notice_days', 'SMALLINT UNSIGNED NOT NULL DEFAULT 30');

  // CRM: archive a customer (hidden from lists, history kept) instead of deleting one that has invoices
  await addColumn(conn, 'customers', 'archived_at', 'DATETIME NULL AFTER notes');
  await addColumn(conn, 'customers', 'archived_by', 'BIGINT UNSIGNED NULL AFTER archived_at');

  // CRM: what kind of business a business customer is
  await addColumn(conn, 'customers', 'business_type', 'VARCHAR(80) NULL AFTER contact_person');

  // Invoices: business address & social pages
  await addColumn(conn, 'invoice_settings', 'contact_details', 'JSON NULL AFTER footer_note');

  // Holidays over several days (one row per day, grouped) + day-before reminder
  await addColumn(conn, 'holidays', 'group_id', 'BIGINT UNSIGNED NULL AFTER name');
  await addColumn(conn, 'holidays', 'reminded_at', 'DATETIME NULL AFTER group_id');
  await addIndex(conn, 'holidays', 'idx_holiday_group', 'group_id');

  // Overdue tasks: a manager's reminder, at most once a day per task
  await addColumn(conn, 'tasks', 'reminded_on', 'DATE NULL AFTER recurring_task_id');
  await addColumn(conn, 'tasks', 'reminded_by', 'BIGINT UNSIGNED NULL AFTER reminded_on');

  // One reporting line: heads of department; loans endorsed by the line manager first
  await addColumn(conn, 'departments', 'head_employee_id', 'BIGINT UNSIGNED NULL AFTER name');
  await addColumn(conn, 'staff_requests', 'endorsed_by', 'BIGINT UNSIGNED NULL AFTER decision_note');
  await addColumn(conn, 'staff_requests', 'endorsed_at', 'DATETIME NULL AFTER endorsed_by');
  await addColumn(conn, 'staff_requests', 'endorse_note', 'VARCHAR(255) NULL AFTER endorsed_at');

  // Goals & KPIs: reviews score results (70%) + behaviours (30%), then HR signs them off
  await addColumn(conn, 'review_settings', 'kpi_weight', 'TINYINT UNSIGNED NOT NULL DEFAULT 70 AFTER self_review');
  await conn.query("ALTER TABLE reviews MODIFY status ENUM('self_review','manager_review','hr_signoff','acknowledgement','completed','cancelled') NOT NULL");
  await addColumn(conn, 'reviews', 'kpi_score', 'DECIMAL(4,2) NULL AFTER overall_score');
  await addColumn(conn, 'reviews', 'behaviour_score', 'DECIMAL(4,2) NULL AFTER kpi_score');
  await addColumn(conn, 'reviews', 'kpi_weight', 'TINYINT UNSIGNED NULL AFTER behaviour_score');
  await addColumn(conn, 'reviews', 'signed_off_by', 'BIGINT UNSIGNED NULL AFTER kpi_weight');
  await addColumn(conn, 'reviews', 'signed_off_at', 'DATETIME NULL AFTER signed_off_by');
  await addColumn(conn, 'reviews', 'signoff_note', 'VARCHAR(500) NULL AFTER signed_off_at');

  // Chat: live channel names are unique (the database stops two at once)
  await addColumn(conn, 'chat_conversations', 'name_key', 'VARCHAR(80) NULL AFTER dm_key');
  const [nameKey] = await conn.query(
    "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_conversations' AND INDEX_NAME = 'uq_chat_name' LIMIT 1"
  );
  if (!nameKey.length) {
    await conn.query("UPDATE chat_conversations SET name_key = LOWER(name) WHERE kind = 'channel' AND archived_at IS NULL");
    // Two live channels with the same name (made before names were unique): the later one gets "-<id>"
    await conn.query(
      `UPDATE chat_conversations c
         JOIN (SELECT organization_id, name_key, MIN(id) AS keep_id FROM chat_conversations
                WHERE name_key IS NOT NULL GROUP BY organization_id, name_key HAVING COUNT(*) > 1) d
           ON d.organization_id = c.organization_id AND d.name_key = c.name_key AND c.id <> d.keep_id
          SET c.name = CONCAT(c.name, '-', c.id), c.name_key = CONCAT(c.name_key, '-', c.id)`
    );
    await conn.query('ALTER TABLE chat_conversations ADD UNIQUE KEY uq_chat_name (organization_id, name_key)');
  }

  // Attendance queries: unexplained absences can come off pay (a setting, off by default)
  await addColumn(conn, 'payroll_settings', 'deduct_absences', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER nhf_rate');
  await addColumn(conn, 'payroll_items', 'absent_days', 'INT UNSIGNED NOT NULL DEFAULT 0 AFTER unpaid_leave_days');
  // A fourth answer: "Others" (they must say what happened)
  await conn.query("ALTER TABLE attendance_queries MODIFY reason ENUM('forgot','away','sick','others') NULL");
}
