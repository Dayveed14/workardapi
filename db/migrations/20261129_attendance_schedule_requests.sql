-- Staff work-schedule changes need approval (supervisor / HR / owner).
-- Run once (Aiven or local). Safe to run again.
CREATE TABLE IF NOT EXISTS attendance_schedule_requests (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  organization_id BIGINT UNSIGNED NOT NULL,
  employee_id     BIGINT UNSIGNED NOT NULL,
  schedule        JSON NULL,                 -- NULL = go back to the company schedule
  note            VARCHAR(255) NULL,         -- the employee's reason
  status          ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
  reviewed_by     BIGINT UNSIGNED NULL,
  review_note     VARCHAR(255) NULL,
  reviewed_at     DATETIME NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_asr_org_status (organization_id, status),
  KEY idx_asr_employee (employee_id, status),
  CONSTRAINT fk_asr_org FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  CONSTRAINT fk_asr_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  CONSTRAINT fk_asr_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
