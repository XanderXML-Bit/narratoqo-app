import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useProjectActions, usePlayerActions, useUIActions } from '@/stores';
import { getProject } from '@/db/schema';
import { segmentText, paginateSegments, type TextSegment, type SegmentPage } from '@/services/segmentation';

const SEGMENTS_PER_PAGE = 5;
const EMPTY_READER = { segments: [], pages: [] };

/** Load the selected project and paginate its text. */
export function useProjectLoader(projectId: string | undefined) {
  const navigate = useNavigate();
  const { setCurrentProject } = useProjectActions();
  const { setPlayerProjectId } = usePlayerActions();
  const { addToast } = useUIActions();
  const [reader, setReader] = useState<{ id: string; segments: TextSegment[]; pages: SegmentPage[] }>();

  useEffect(() => {
    let active = true;
    setCurrentProject(null);
    setPlayerProjectId(null);
    async function loadProject() {
      if (!projectId) return;
      try {
        const project = await getProject(projectId);
        if (!active) return;
        if (project) {
          const segments = segmentText(project.originalContent, project.id);
          setReader({ id: project.id, segments, pages: paginateSegments(segments, SEGMENTS_PER_PAGE) });
          setCurrentProject(project);
          setPlayerProjectId(project.id);
        } else {
          addToast({ type: 'error', message: 'Project not found' });
          navigate('/');
        }
      } catch {
        if (!active) return;
        addToast({ type: 'error', message: 'Failed to load project' });
        navigate('/');
      }
    }

    void loadProject();
    return () => { active = false; };
  }, [projectId, setCurrentProject, setPlayerProjectId, addToast, navigate]);

  return reader && reader.id === projectId ? reader : EMPTY_READER;
}
