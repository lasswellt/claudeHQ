-- Local terminal attach: where a session's tmux pane lives (JSON: socket, session, pane) and the ssh host a machine is reached by.
ALTER TABLE sessions ADD COLUMN tmux_target TEXT;
ALTER TABLE machines ADD COLUMN ssh_host TEXT;
