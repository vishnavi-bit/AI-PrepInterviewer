
import * as Sentry from "@sentry/react";

Sentry.init({
  dsn: "https://fce811bf9063e1df19ee6ee0f7e81221@o4512541952245760.ingest.us.sentry.io/4512552423391232",
  environment: import.meta.env.MODE,
  beforeSend(event) {
    delete event.request;
    delete event.user;
    delete event.breadcrumbs;
    delete event.extra;
    delete event.transaction;
    event.message = "Unhandled frontend exception";
    delete event.logentry;
    event.exception?.values?.forEach((value) => {
      value.value = `${value.type ?? "Error"} (message redacted)`;
    });
    return event;
  },
});
