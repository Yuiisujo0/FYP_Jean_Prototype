import { Upload } from 'lucide-react';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { CommandPalette } from '../components/CommandPalette';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { useWorkspace } from './WorkspaceContext';

type Dialog = 'import' | 'palette' | null;

interface Dialogs {
  openCreate: () => void;
  openImport: () => void;
  openPalette: () => void;
}

const DialogsContext = createContext<Dialogs | null>(null);

export function DialogsProvider({ children }: { children: ReactNode }) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const navigate = useNavigate();
  const close = useCallback(() => setDialog(null), []);
  const value = useMemo<Dialogs>(() => ({
    // A new workflow starts from a request: the AI picks the dataset and the workflow is named from the request.
    openCreate: () => { setDialog(null); navigate('/generate'); },
    openImport: () => setDialog('import'),
    openPalette: () => setDialog('palette'),
  }), [navigate]);

  return (
    <DialogsContext.Provider value={value}>
      {children}
      {dialog === 'import' && <ImportDialog onClose={close} />}
      <CommandPalette open={dialog === 'palette'} onOpen={value.openPalette} onClose={close} onCreate={value.openCreate} />
    </DialogsContext.Provider>
  );
}

export function useDialogs(): Dialogs {
  const ctx = useContext(DialogsContext);
  if (!ctx) throw new Error('useDialogs must be used inside <DialogsProvider>');
  return ctx;
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const { importFlow } = useWorkspace();
  const navigate = useNavigate();

  const pick = async (file?: File) => {
    if (!file) return;
    const flow = await importFlow(file);
    if (flow) {
      onClose();
      navigate(`/editor/${flow.id}`);
    }
  };

  return (
    <Modal
      title="Import a workflow"
      description="Choose a jwork workflow file you exported earlier."
      icon={<Upload size={20} />}
      onClose={onClose}
      actions={<Button variant="ghost" onClick={onClose}>Cancel</Button>}
    >
      <label className="dropzone">
        <Upload size={22} />
        <b>Choose a JSON file</b>
        <small>.jwork.json or .json</small>
        <input type="file" accept="application/json,.json" onChange={e => pick(e.target.files?.[0])} />
      </label>
    </Modal>
  );
}
