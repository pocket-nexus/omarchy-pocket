// Phone and Messages as the f9900's shell knows them: the two applets, what
// they ask of each other, and what opens them from outside (a notification,
// a tel: or sms: link: f9900/telephony).
import { createEffect, createRoot } from "solid-js";
import { onEvent, request } from "../bridge.ts";
import { openApplet } from "../applets/applet.ts";
import { phoneAppFront } from "../phone-windows.ts";
import { F9900 } from "../screen.ts";
import { closeCard } from "../stage/card.tsx";
import { addContact, listsCalls, phoneShown, registerPhone, showPhone } from "./dialer.tsx";
import { calls, watchDaemon } from "./line.ts";
import { messagesShown, openedThread, registerMessages, showMessages } from "./messages.tsx";
import { callShown, hideCall } from "./ongoing.ts";
import { APPS } from "./open.ts";

// the other devices are no phones
if (F9900) {
  registerPhone();
  registerMessages();
  watchDaemon(() => phoneShown() || messagesShown() || calls().length > 0);

  APPS.addContact = (number) => {
    openApplet("phone");
    addContact(number);
  };
  APPS.writeTo = (number) => {
    openApplet("messages");
    showMessages({ number });
  };

  onEvent((event) => {
    if (event.event !== "phoneOpen") return;
    closeCard();
    hideCall();
    openApplet(event.app);
    if (event.app === "phone") showPhone(event);
    else showMessages(event);
  });

  // what is read as it comes needs no notification
  createRoot(() => {
    let told = "";
    createEffect(() => {
      const seen = !phoneAppFront() && !callShown();
      const [thread, records] = [seen ? openedThread() : 0, seen && listsCalls()];
      const text = `${thread} ${records}`;
      if (text === told) return;
      told = text;
      void request({ method: "phoneWatch", thread, records }).catch(() => (told = ""));
    });
  });
}
