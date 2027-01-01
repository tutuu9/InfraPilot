//! Decides which changes among the open alerts a person should hear about while the window is out of sight.

use std::collections::{BTreeSet, HashMap};

use serde::Deserialize;

/// Above this, one notification for all: after an outage dozens may open in the same moment.
const ONE_BY_ONE: usize = 3;

/// An open alert, as the control plane lists it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub id: String,
    pub server_id: String,
    pub server_name: String,
    pub title: String,
    pub severity: String,
    pub silenced: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Note {
    pub title: String,
    pub text: String,
    /// The server to show when the notification is clicked, as the control plane names it.
    pub server: Option<String>,
}

#[derive(Default)]
pub struct Watch {
    /// Empty until the first look: what was open before is no news.
    known: Option<HashMap<String, Alert>>,
}

impl Watch {
    /// Takes all open alerts and returns what changed since the last time.
    pub fn news(&mut self, open: Vec<Alert>) -> Vec<Note> {
        let Some(known) = &self.known else {
            self.keep(open);
            return Vec::new();
        };
        let fresh: Vec<&Alert> = open
            .iter()
            .filter(|alert| !known.contains_key(&alert.id))
            .filter(|alert| !alert.silenced && alert.severity != "info")
            .collect();
        let mut over: Vec<&Alert> = known
            .values()
            .filter(|alert| alert.severity == "critical" && !alert.silenced)
            .filter(|alert| open.iter().all(|other| other.id != alert.id))
            .collect();
        over.sort_by(|a, b| (&a.title, &a.id).cmp(&(&b.title, &b.id)));

        let mut notes = describe(&fresh, "", "new alerts");
        notes.extend(describe(&over, "Resolved: ", "critical alerts resolved"));
        self.keep(open);
        notes
    }

    fn keep(&mut self, open: Vec<Alert>) {
        self.known = Some(open.into_iter().map(|a| (a.id.clone(), a)).collect());
    }
}

fn describe(alerts: &[&Alert], prefix: &str, many: &str) -> Vec<Note> {
    if alerts.len() <= ONE_BY_ONE {
        return alerts
            .iter()
            .map(|alert| Note {
                title: format!("{prefix}{}", alert.title),
                text: alert.server_name.clone(),
                server: Some(alert.server_id.clone()),
            })
            .collect();
    }
    let servers: BTreeSet<&str> = alerts.iter().map(|a| a.server_name.as_str()).collect();
    let servers: Vec<&str> = servers.into_iter().collect();
    vec![Note {
        title: format!("{} {many}", alerts.len()),
        text: servers.join(", "),
        server: None,
    }]
}

/// What the icon next to the clock says when the mouse rests on it.
pub fn summary(open: &[Alert]) -> String {
    match open.iter().filter(|alert| !alert.silenced).count() {
        0 => "InfraPilot: no open alerts".into(),
        1 => "InfraPilot: 1 open alert".into(),
        count => format!("InfraPilot: {count} open alerts"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alert(id: &str, severity: &str) -> Alert {
        Alert {
            id: id.into(),
            server_id: "s1".into(),
            server_name: "vps".into(),
            title: format!("{id} is down"),
            severity: severity.into(),
            silenced: false,
        }
    }

    fn titles(notes: &[Note]) -> Vec<&str> {
        notes.iter().map(|note| note.title.as_str()).collect()
    }

    #[test]
    fn only_news_is_announced_and_only_once() {
        let mut watch = Watch::default();
        let old = alert("old", "critical");
        assert!(watch.news(vec![old.clone()]).is_empty());

        let notes = watch.news(vec![old.clone(), alert("web", "warning")]);
        assert_eq!(titles(&notes), ["web is down"]);
        assert_eq!(notes[0].server.as_deref(), Some("s1"));
        assert!(watch.news(vec![old, alert("web", "warning")]).is_empty());
    }

    #[test]
    fn the_end_is_only_announced_for_critical_alerts() {
        let mut watch = Watch::default();
        watch.news(vec![alert("db", "critical"), alert("web", "warning")]);
        assert_eq!(titles(&watch.news(vec![])), ["Resolved: db is down"]);
        assert!(watch.news(vec![]).is_empty());
    }

    #[test]
    fn silenced_and_informational_alerts_make_no_noise() {
        let mut watch = Watch::default();
        watch.news(vec![]);
        let quiet = Alert {
            silenced: true,
            ..alert("db", "critical")
        };
        assert!(
            watch
                .news(vec![quiet.clone(), alert("note", "info")])
                .is_empty()
        );
        assert!(watch.news(vec![]).is_empty());
        assert_eq!(summary(&[quiet]), "InfraPilot: no open alerts");
    }

    #[test]
    fn a_wave_of_alerts_becomes_one_notification() {
        let mut watch = Watch::default();
        watch.news(vec![]);
        let wave = ["a", "b", "c", "d"].map(|id| alert(id, "critical"));
        let notes = watch.news(wave.to_vec());
        assert_eq!(titles(&notes), ["4 new alerts"]);
        assert_eq!(notes[0].text, "vps");
        assert_eq!(titles(&watch.news(vec![])), ["4 critical alerts resolved"]);
    }
}
