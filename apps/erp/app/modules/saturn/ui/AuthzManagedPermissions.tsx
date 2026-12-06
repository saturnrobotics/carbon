// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { StoredGrant } from "@carbon/database/access-write";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  useRouteDialog,
  VStack
} from "@carbon/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { LuShieldCheck } from "react-icons/lu";
import AccessGrid, {
  type AccessGridMode
} from "~/modules/users/ui/components/AccessGrid.ee";

type AuthzManagedPermissionsProps = {
  title?: string;
  accessUrl: string;
  /** What the subject holds now: a role's grants, or a person's overrides. */
  grants?: StoredGrant[];
  mode?: AccessGridMode;
  /** The company's Admin type, or a person on it: Full everywhere. */
  admin?: boolean;
};

const unchanged = () => undefined;

/**
 * Replaces a Carbon permission editor while HQ manages permissions (HQ plan
 * 0006B): what Carbon currently holds, read-only, and a link to change it in HQ.
 */
const AuthzManagedPermissions = ({
  title,
  accessUrl,
  grants,
  mode,
  admin
}: AuthzManagedPermissionsProps) => {
  const { t } = useLingui();
  const dialog = useRouteDialog();

  return (
    <Modal
      open={dialog.open}
      onOpenChange={(open) => {
        if (!open) dialog.close();
      }}
    >
      <ModalContent size="xlarge">
        <ModalHeader>
          <ModalTitle>{title || t`Permissions`}</ModalTitle>
        </ModalHeader>
        <ModalBody className="max-h-[70dvh] overflow-y-auto">
          <VStack spacing={4}>
            <Alert variant="info">
              <LuShieldCheck />
              <AlertTitle>
                <Trans>Managed in HQ</Trans>
              </AlertTitle>
              <AlertDescription>
                <p>
                  <Trans>
                    Carbon permissions are managed in HQ, so they cannot be
                    changed here.
                  </Trans>
                </p>
                <a className="underline" href={accessUrl}>
                  <Trans>Open HQ access</Trans>
                </a>
              </AlertDescription>
            </Alert>
            {grants && (
              <AccessGrid
                value={grants}
                mode={mode}
                admin={admin}
                onChange={unchanged}
                isDisabled
              />
            )}
          </VStack>
        </ModalBody>
        <ModalFooter>
          <Button size="md" variant="solid" onClick={dialog.close}>
            <Trans>Close</Trans>
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default AuthzManagedPermissions;
