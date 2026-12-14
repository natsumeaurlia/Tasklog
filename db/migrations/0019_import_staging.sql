-- Keep staged import projects and their newly invited users isolated until import finishes,
-- and track completed imports so search backfill stays accurate across handles.
ALTER TABLE projects ADD COLUMN importing INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN import_staging INTEGER NOT NULL DEFAULT 0;
ALTER TABLE space_settings ADD COLUMN import_epoch INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_projects_importing ON projects(importing) WHERE importing = 1;
CREATE INDEX IF NOT EXISTS idx_users_import_staging ON users(import_staging) WHERE import_staging >= 1;
CREATE INDEX IF NOT EXISTS idx_projects_created_by ON projects(created_by);
CREATE INDEX IF NOT EXISTS idx_issues_updated_by ON issues(updated_by);
CREATE INDEX IF NOT EXISTS idx_issue_comments_created_by ON issue_comments(created_by);
CREATE INDEX IF NOT EXISTS idx_wikis_created_by ON wikis(created_by);
CREATE INDEX IF NOT EXISTS idx_wikis_updated_by ON wikis(updated_by);
CREATE INDEX IF NOT EXISTS idx_activities_created_by ON activities(created_by);
CREATE INDEX IF NOT EXISTS idx_notifications_sender_id ON notifications(sender_id);
CREATE INDEX IF NOT EXISTS idx_notifications_project_id ON notifications(project_id);
CREATE INDEX IF NOT EXISTS idx_stars_user_id ON stars(user_id);
CREATE INDEX IF NOT EXISTS idx_wiki_revisions_updated_by ON wiki_revisions(updated_by);
CREATE INDEX IF NOT EXISTS idx_attachments_uploaded_by ON attachments(uploaded_by);
CREATE INDEX IF NOT EXISTS idx_documents_created_by ON documents(created_by);
CREATE INDEX IF NOT EXISTS idx_documents_updated_by ON documents(updated_by);
CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team_members(user_id);
CREATE INDEX IF NOT EXISTS idx_issue_templates_assignee ON issue_templates(default_assignee_id);
CREATE INDEX IF NOT EXISTS idx_project_webhooks_created_by ON project_webhooks(created_by);
CREATE INDEX IF NOT EXISTS idx_recurring_issues_assignee ON recurring_issues(assignee_id);
CREATE INDEX IF NOT EXISTS idx_recurring_issues_created_by ON recurring_issues(created_by);
CREATE INDEX IF NOT EXISTS idx_recurring_issues_updated_by ON recurring_issues(updated_by);
CREATE INDEX IF NOT EXISTS idx_issue_share_links_created_by ON issue_share_links(created_by);
CREATE INDEX IF NOT EXISTS idx_saved_filters_project_id ON saved_filters(project_id);
CREATE INDEX IF NOT EXISTS idx_notifications_comment_id ON notifications(comment_id) WHERE comment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activities_wiki_id ON activities(wiki_id) WHERE wiki_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documents_parent_id ON documents(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_recurring_issues_type ON recurring_issues(issue_type_id);
CREATE INDEX IF NOT EXISTS idx_recurring_issues_category ON recurring_issues(category_id);
CREATE INDEX IF NOT EXISTS idx_recurring_issues_milestone ON recurring_issues(milestone_id);
CREATE INDEX IF NOT EXISTS idx_issue_templates_type ON issue_templates(issue_type_id);
