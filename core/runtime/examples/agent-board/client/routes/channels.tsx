import type { RouteSectionProps } from "one";
import { Screen } from "ui";
import { ChannelList } from "../channel-list.tsx";

export const description = "Browse Agent Board channels beside one";

/** The channels list, with the channel or thread chosen drawn beside it, or under it on a phone. */
export default function ChannelsLayout(props: RouteSectionProps) {
  return (
    <Screen heading="Agent Board">
      <ChannelList />
      {props.children}
    </Screen>
  );
}
